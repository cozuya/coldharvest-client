import { proofBoundary } from './lean-proof-boundary.ts';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { leanFoundSchema, safeRelativePathSchema } from '@coldharvest/contracts/go-v2';
import type { z } from 'zod';
import * as tar from 'tar-stream';
import type { ContentRef } from './artifacts.ts';
import { LookupUnavailable, publicReference, type LookupReader } from './novelty-http.ts';
import { lookupText, searchWords, topicalWords, type LookupContext, type LookupRecord } from './novelty-scholarly.ts';

type Lean = z.infer<typeof leanFoundSchema>;
type LeanService = Extract<LookupRecord['service'], 'ColdHarvest' | 'formal-conjectures' | 'Mathlib' | 'Source links'>;
export type LeanReader = (ref: ContentRef, limit: number, signal: AbortSignal) => Promise<Buffer>;

export const leanArchives = [
  {
    service: 'formal-conjectures',
    project: 'google-deepmind/formal-conjectures',
    commit: 'b576d527b271b936f9e61c0e367c302d7386bc80',
  },
  {
    service: 'Mathlib',
    project: 'leanprover-community/mathlib4',
    commit: 'cedb8afa01aa10d8483a3740b748a59502bb8c7e',
  },
] as const;
type Archive = (typeof leanArchives)[number];
const fileLimit = 256 * 1024;
const archiveLimit = 48 * 1024 * 1024;
const expandedLimit = 256 * 1024 * 1024;
const retainedPerRepository = 10;

const github = 'https://github.com';
const encodePath = (value: string) => value.split('/').map(encodeURIComponent).join('/');
const errorText = (error: unknown) =>
  error instanceof LookupUnavailable ? error.message : 'Evidence could not be read or parsed within the lookup limits.';
const layout = (file: string, url: string, repository: string | null = null, commit: string | null = null) => ({
  file,
  url,
  repository,
  commit,
  leanVersion: null,
  mathlibVersion: null,
});

function result(
  service: LeanService,
  query: string,
  lean: ScoredLean[],
  limitations: string[],
  hitCount = lean.length
) {
  const lookup: LookupRecord = {
    service,
    query: lookupText(query, 500)!,
    hits: hitCount,
    results: lean.slice(0, 12).map(({ lead }) => ({
      title: lookupText(lead.declaration ?? lead.file, 260) ?? 'Lean source',
      url: lead.url,
      detail: `${lead.kind.replaceAll('_', ' ')} with a ${lead.matchesTarget} match.`,
    })),
    limitation: lookupText(
      [
        ...(lean.length
          ? [
              "Proof labels follow Lean's sorry rule; a proof after an admission in its file counts as partial. Labels assume the file compiles; this lookup does not compile Lean or check imported dependencies.",
            ]
          : []),
        ...limitations,
        ...(hitCount > 12 ? ['The lookup summarizes a bounded selection of matches.'] : []),
      ].join(' '),
      860
    ),
  };
  return { lookup, lean };
}

// Blank comments, and string and character literals unless kept. Offsets are unchanged.
function stripComments(source: string, keepLiterals = false): string {
  const tokens = /\/-|--[^\n]*|(?<![\p{L}\p{M}\p{N}_'])'(?:\\[^\n]|[^'\\\n])'|"(?:\\.|[^"\\])*"/gsu;
  const block = /\/-|-\//gu;
  const blank = (text: string) => text.replace(/[^\n]/g, ' ');
  let depth = 0,
    index = 0,
    code = '';
  for (;;) {
    const instrument = depth > 0 ? block : tokens;
    instrument.lastIndex = index;
    const match = instrument.exec(source);
    const gap = source.slice(index, match?.index ?? source.length);
    code += depth > 0 ? blank(gap) : gap;
    if (!match) return code;
    if (match[0] === '/-') depth++;
    else if (match[0] === '-/') depth--;
    code += keepLiterals && /^['"]/u.test(match[0]) ? match[0] : blank(match[0]);
    index = instrument.lastIndex;
  }
}

interface Declaration {
  name: string | null;
  statement: string;
  kind: Lean['kind'];
  line: number;
  endLine: number;
  inheritedContext: boolean;
}
// Keep proof syntax within its command. Inline attributes belong to the same
// command while standalone attributes also delimit the preceding one.
const commandStarts =
  /^([ \t]*)(?:(?:set_option|open|attribute)\b[^\n]*?[ \t]in[ \t]+)*(?:@\[(?:[^\[\]\n]|\[[^\[\]\n]*\])*\][ \t]*)*(?:(?:(?:private|protected|public|local|scoped|noncomputable|unsafe|partial|nonrec|meta)[ \t]+)*(theorem|lemma|axiom|def|opaque|abbrev|instance|example|inductive|coinductive|structure|class|variable|variables|universe|universes|end|namespace|section|set_option|attribute|open|export|syntax|macro|macro_rules|elab|notation|prefix|infix|infixl|infixr|postfix|module|import|mutual|initialize|builtin_initialize|add_decl_doc|include|omit|proof_wanted|alias|run_cmd|deriving|irreducible_def|notation3)\b|@\[|#[A-Za-z_]+)/gmu;
const declaredName =
  /^[ \t\n]*((?:«[^»\n]+»|[\p{L}_][\p{L}\p{M}\p{N}\p{Sk}_’'!?]*)(?:\.(?:«[^»\n]+»|[\p{L}_][\p{L}\p{M}\p{N}\p{Sk}_’'!?]*))*)(?:\.\{[^}\n]*\})?(?=[\s:({\[]|$)/u;

// Lean's completeness rule: a declaration is incomplete when it uses sorry (admit
// and stop elaborate to sorry). Lean rejects any other unresolved placeholder
// (`_`, `?_`), so for source that compiles this needs no inference about tactic
// proof state. A later declaration can depend on an admission or local axiom
// without naming it (instances, simp sets, notation, renaming, defaults), so every
// proof after the first admission in a file is partial. Lean elaborates commands in
// order, except that a mutual block is one unit. Whether a file compiles, and what
// imported declarations rest on, needs elaboration, which this lookup does not do
// (#70 verifies Lean). Each populated lookup states that assumption.
// Guillemets quote an identifier: «sorryAx» names the same axiom.
const admittedTerm =
  /(?<![\p{L}\p{M}\p{N}_.'«])(?:_root_\.)?(?:sorry|sorryAx|admit|«(?:sorry|sorryAx)»)(?![\p{L}\p{M}\p{N}_'»!?])/u;
// The stop tactic, after a tactic separator or combinator; elsewhere it is a name.
const stopTactic =
  /(?:^|[;·(|]|<;>|=>|(?<![\p{L}\p{M}\p{N}_.'«])(?:by|try|all_goals|any_goals|repeat'?|focus|iterate[ \t]+\d+|first))[ \t]*stop(?![\p{L}\p{M}\p{N}_'»!?])(?![ \t]*(?:=>|:))/mu;
function admits(text: string): boolean {
  if (admittedTerm.test(text)) return true;
  const tactics = text.search(/(?<![\p{L}\p{M}\p{N}_.'«])by(?![\p{L}\p{M}\p{N}_'»!?])/u);
  return tactics >= 0 && stopTactic.test(text.slice(tactics));
}

const component = /«[^»\n]+»|[\p{L}_][\p{L}\p{M}\p{N}\p{Sk}_’'!?]*/u.source;
const referenceToken = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_'«».])(?:${component})(?:\\.(?:${component}))*`, 'gu');
// Name components with guillemets removed: «Nat» and Nat name the same constant.
const components = (name: string) =>
  [...name.matchAll(new RegExp(component, 'gu'))].map(([part]) => part.replace(/^«([\s\S]*)»$/u, '$1'));
// Commands whose names or notation symbols can give statement text a local meaning.
const definitions = new Set([
  'def',
  'abbrev',
  'opaque',
  'instance',
  'axiom',
  'structure',
  'class',
  'inductive',
  'coinductive',
  'irreducible_def',
]);
const notations = /^(?:notation|notation3|prefix|infix|infixl|infixr|postfix|macro|syntax)$/u;

function declarations(source: string): Declaration[] {
  const code = stripComments(source);
  const literal = stripComments(source, true);
  let admittedBefore = false;
  // Mutual declarations can refer forward, so an admission covers the block.
  let mutualUntil = -1;
  // Short names and notation symbols defined earlier in this file.
  const localNames = new Set<string>();
  const localSymbols = new Set<string>();
  let localInstances = false;
  let nextLine = 1,
    position = 0;
  const commands = [...code.matchAll(commandStarts)].map((head) => {
    let newline: number;
    while ((newline = code.indexOf('\n', position)) !== -1 && newline < head.index) {
      nextLine++;
      position = newline + 1;
    }
    // Masked doc comments retain character offsets but can change lexical indentation.
    return { head, line: nextLine, indent: /^[ \t]*/u.exec(source.slice(head.index))![0].length };
  });
  const lastLine = nextLine + [...code.slice(position).matchAll(/\n/gu)].length;
  const output: Declaration[] = [];
  const enclosingBinders = [false];
  const namespaces = [''];
  for (const [index, { head, indent, line }] of commands.entries()) {
    const keyword = head[2];
    if (keyword === 'section' || keyword === 'namespace' || keyword === 'mutual') {
      enclosingBinders.push(false);
      const parent = namespaces.at(-1)!;
      const name = keyword === 'namespace' ? declaredName.exec(code.slice(head.index + head[0].length))?.[1] : null;
      namespaces.push(name ? (name.startsWith('_root_.') ? name.slice(7) : parent + name) + '.' : parent);
    }
    if (keyword === 'end' && enclosingBinders.length > 1) {
      enclosingBinders.pop();
      namespaces.pop();
    }
    if (
      keyword === 'variable' ||
      keyword === 'variables' ||
      keyword === 'include' ||
      keyword === 'universe' ||
      keyword === 'universes'
    )
      enclosingBinders[enclosingBinders.length - 1] = true;
    const nextHead = commands[index + 1]?.head.index ?? code.length;
    if (keyword === 'mutual') {
      let close = index + 1;
      while (close < commands.length && commands[close]!.head[2] !== 'end') close++;
      if (admits(code.slice(head.index + head[0].length, commands[close]?.head.index ?? code.length)))
        mutualUntil = close;
    }
    const incomplete = admittedBefore || index < mutualUntil;
    const start = head.index + head[0].length;
    // Every command that adds to the environment counts, including structure defaults,
    // variables and notation. Examples and #-commands (#check, #eval) add nothing, and
    // proof_wanted elaborates its statement without adding a declaration, so later
    // commands cannot use it (Mathlib builds with it and without sorry).
    const adds = keyword !== 'example' && keyword !== 'proof_wanted' && !head[0].trimStart().startsWith('#');
    admittedBefore ||= keyword === 'axiom' || (adds && admits(code.slice(head.index, nextHead)));
    // Instances change what notation in later statements means without being named.
    const previous = commands[index - 1]?.head;
    localInstances ||=
      keyword === 'instance' ||
      keyword === 'deriving' ||
      (keyword === 'attribute' && /^\s*\[[^\]]*\binstance\b/u.test(code.slice(start, nextHead))) ||
      /@\[[^\]]*\binstance\b/u.test(head[0]) ||
      (previous?.[2] === undefined &&
        previous?.[0].trimStart().startsWith('@[') === true &&
        /@\[[^\]]*\binstance\b/u.test(code.slice(previous.index, head.index)));
    if (keyword && notations.test(keyword))
      for (const [symbol] of literal.slice(start, nextHead).matchAll(/"(?:\\.|[^"\\])*"/gu)) {
        const text = symbol.slice(1, -1).trim();
        if (text) localSymbols.add(text);
      }
    const name = keyword === 'example' ? null : declaredName.exec(code.slice(start));
    if (keyword && definitions.has(keyword) && name?.[1]) localNames.add(components(name[1]).at(-1)!);
    // proof_wanted (Batteries) states a wanted result without adding a proof.
    const stated = keyword === 'axiom' || keyword === 'proof_wanted';
    if (keyword !== 'theorem' && keyword !== 'lemma' && keyword !== 'example' && !stated) continue;
    if (!name && keyword !== 'example') continue;
    let end = index + 1;
    while (end < commands.length && commands[end]!.indent > indent) end++;
    const restStart = start + (name?.[0].length ?? 0);
    const rest = code.slice(restStart, commands[end]?.head.index ?? code.length);
    const boundary = proofBoundary(rest);
    const header = boundary ? rest.slice(0, boundary.start) : rest;
    const body = boundary ? rest.slice(boundary.body).trim() : '';
    if (!header.trim() || !rest.includes(':')) continue;
    // Match on the declared text, including string and character literals.
    const statement = literal
      .slice(restStart, restStart + header.length)
      .trim()
      .replace(/^:\s*/, '');
    // Equal text has a different meaning when it uses the file's own definitions.
    const localMeaning =
      localInstances ||
      [...header.matchAll(referenceToken)].some(([token]) => components(token).some((part) => localNames.has(part))) ||
      [...localSymbols].some((symbol) => statement.includes(symbol));
    const noProofBody = !body || body === 'by';
    const onlyPlaceholder = /^(?:(?:by\s+(?:exact\s+)?)?(?:sorry|admit)|by\s+stop)\s*$/u.test(body);
    const kind =
      noProofBody || stated || onlyPlaceholder ? 'statement' : incomplete || admits(rest) ? 'partial_proof' : 'proof';
    const endLine = commands[end] ? commands[end]!.line - 1 : lastLine;
    const localName = name?.[1];
    const qualified = localName?.startsWith('_root_.')
      ? localName.slice(7)
      : localName
        ? namespaces.at(-1)! + localName
        : null;
    output.push({
      name: qualified,
      statement,
      kind,
      line,
      endLine,
      inheritedContext: enclosingBinders.includes(true) || localMeaning,
    });
  }
  return output;
}

// Collapse whitespace outside string and character literals, whose contents are part
// of the proposition.
const statementKey = (text: string) =>
  text
    .toWellFormed()
    .replace(
      /("(?:\\.|[^"\\])*"|(?<![\p{L}\p{M}\p{N}_'])'(?:\\[^\n]|[^'\\\n])')|[\s\p{Cc}\p{Cf}]+/gu,
      (_match, literal: string | undefined) => literal ?? ' '
    )
    .trim();

function matching(context: LookupContext) {
  const { title, statement, sources, standingRecord } = context.attempt.problem;
  const topical = topicalWords(context);
  // A short catalog name (e.g. P vs NP) can contain no searchable title words.
  // Prefer words repeated in the solved claim before taking further terms from its statement.
  const targetWords =
    topical.title.length >= 3
      ? topical.title
      : [...new Set([...topical.title, ...topical.shared, ...searchWords(statement)])].slice(0, 6);
  const claimWords = topical.shared.filter((word) => !targetWords.includes(word));
  const minimumMatches = Math.max(2, Math.min(3, targetWords.length + claimWords.length));
  const sourceIds = sources.flatMap((source) => {
    const url = publicReference(source.url);
    return url?.hostname.replace(/^www\./, '') === 'erdosproblems.com' && /^\/\d+\/?$/.test(url.pathname)
      ? [url.pathname.split('/')[1]!]
      : [];
  });
  // An exact match to a formal statement of the incumbent is only a lead about this improvement.
  const explicit = !standingRecord && /^`([^`\n]{18,600})`$/.exec(statement.trim())?.[1];
  const expression = explicit && statementKey(explicit);
  return {
    query: lookupText(
      [title, ...targetWords.filter((word) => !topical.title.includes(word)), ...claimWords].join(' '),
      360
    )!,
    score(file: string, declaration: Declaration) {
      if (expression && statementKey(declaration.statement) === expression)
        return declaration.inheritedContext ? 900 : 1000;
      const source = /(?:^|\/)ErdosProblems\/(\d+)\.lean$/i.exec(file)?.[1];
      if (source && sourceIds.includes(source))
        return declaration.name?.split('.').at(-1) === `erdos_${source}` ? 100 : 70;
      const words = `${file} ${declaration.name ?? ''} ${declaration.statement}`
        .replace(/[\/_-]/g, ' ')
        .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');
      const available = new Set(searchWords(words));
      const target = targetWords.filter((word) => available.has(word)).length;
      const claim = claimWords.filter((word) => available.has(word)).length;
      const titleMatch = topical.title.length === 0 || topical.title.some((word) => available.has(word));
      return titleMatch && target >= 1 && target + claim >= minimumMatches ? target * 2 + claim : 0;
    },
  };
}

type ScoredLean = { lead: Lean; score: number; line: number };
const byScore = (left: ScoredLean, right: ScoredLean) =>
  right.score - left.score || (left.lead.file ?? '').localeCompare(right.lead.file ?? '') || left.line - right.line;

function leanFile(
  source: string,
  fields: Omit<Lean, 'kind' | 'matchesTarget' | 'declaration'>,
  match: ReturnType<typeof matching>,
  anchor: boolean,
  hints?: { names: Set<string>; lines: Set<number> }
): ScoredLean[] {
  return declarations(source).flatMap((declaration) => {
    const score = match.score(fields.file ?? '', declaration);
    const parsed = leanFoundSchema.safeParse({
      ...fields,
      url: anchor ? `${fields.url.split('#')[0]}#L${declaration.line}` : fields.url,
      declaration: lookupText(declaration.name, 500),
      kind: declaration.kind,
      // A source/path or keyword match is a candidate. Scope and polarity can differ.
      matchesTarget: score === 1000 ? 'exact' : score > 0 ? 'related' : 'unclear',
    });
    if (!parsed.success) return [];
    // Preserve a cited declaration before applying per-file and overall caps.
    // A citation identifies what to inspect, independently of its semantic match.
    const cited =
      hints &&
      ((declaration.name && hints.names.has(declaration.name)) ||
        [...hints.lines].some((line) => line >= declaration.line && line <= declaration.endLine));
    return [{ lead: parsed.data, score: cited ? Math.max(950, score) : score, line: declaration.line }];
  });
}

async function scanArchive(
  archive: Archive,
  compressed: Buffer,
  match: ReturnType<typeof matching>,
  signal: AbortSignal
) {
  const extract = tar.extract();
  let expanded = 0;
  const bound = new Transform({
    transform(chunk: Buffer, _, callback) {
      expanded += chunk.byteLength;
      if (expanded > expandedLimit) callback(new LookupUnavailable('Expanded Lean archive exceeded the size limit.'));
      else callback(null, chunk);
    },
  });
  const done = pipeline(Readable.from([compressed]), createGunzip(), bound, extract, { signal });
  // Observe both the iterator and pipeline errors.
  void done.catch(() => {});
  const candidates: ScoredLean[] = [];
  let leanVersion: string | null = null,
    mathlibVersion: string | null = null;
  let skipped = 0,
    unsupported = 0,
    scanned = 0,
    matched = 0,
    metadataUnreadable = false;
  const name = archive.project.split('/')[1]!;
  const root = `${name}-${archive.commit}/`;
  const repository = `${github}/${archive.project}`;
  try {
    for await (const entry of extract) {
      signal.throwIfAborted();
      const { name: entryName, size, type } = entry.header;
      const file = entryName.startsWith(root) ? entryName.slice(root.length) : '';
      const valid = type === 'file' && safeRelativePathSchema.safeParse(file).success;
      if (!valid && type === 'file' && file.endsWith('.lean')) unsupported++;
      const leanSource = valid && file.endsWith('.lean');
      const metadata = valid && ['lean-toolchain', 'lake-manifest.json'].includes(file);
      if ((!leanSource && !metadata) || size === undefined || size > fileLimit) {
        if (leanSource) skipped++;
        entry.resume();
        continue;
      }
      const bytes: Buffer[] = [];
      for await (const part of entry) {
        if (!Buffer.isBuffer(part)) throw new LookupUnavailable('Unrecognized Lean archive data.');
        bytes.push(part);
      }
      const source = Buffer.concat(bytes).toString('utf8');
      if (file === 'lean-toolchain') {
        leanVersion = /leanprover\/lean4:(v[0-9][a-zA-Z0-9.-]*)/.exec(source)?.[1] ?? null;
        continue;
      }
      if (file === 'lake-manifest.json') {
        try {
          const manifest = JSON.parse(source);
          const rev = Array.isArray(manifest?.packages)
            ? manifest.packages.find((value: { name?: unknown }) => value?.name === 'mathlib')?.rev
            : null;
          mathlibVersion = typeof rev === 'string' && /^[a-f0-9]{40}$/.test(rev) ? rev : null;
        } catch {
          metadataUnreadable = true;
        }
        continue;
      }
      scanned++;
      const fields = layout(
        file,
        `${repository}/blob/${archive.commit}/${encodePath(file)}`,
        repository,
        archive.commit
      );
      for (const candidate of leanFile(source, fields, match, true)) {
        if (candidate.score === 0) continue;
        matched++;
        candidates.push(candidate);
        candidates.sort(byScore);
        if (candidates.length > retainedPerRepository) candidates.pop();
      }
    }
    await done;
  } finally {
    extract.destroy();
    await done.catch(() => {});
  }
  if (!scanned) throw new LookupUnavailable('Archive contained no readable Lean source at the pinned revision.');
  if (archive.service === 'Mathlib') mathlibVersion = archive.commit;
  const lean = candidates.map((candidate) => ({
    ...candidate,
    lead: { ...candidate.lead, leanVersion, mathlibVersion },
  }));
  const observations = [`Scanned ${scanned} Lean files for matching declarations. Source inspection only.`];
  if (metadataUnreadable) observations.push('The dependency manifest could not be read.');
  if (unsupported) observations.push(`${unsupported} Lean files had unsupported paths.`);
  if (skipped) observations.push(`${skipped} Lean files exceeded the per-file size limit.`);
  if (matched > lean.length) observations.push(`Retained ${lean.length} of ${matched} candidate declarations.`);
  return { lean, observations, matched };
}

async function archiveLookup(
  archive: Archive,
  read: LookupReader,
  match: ReturnType<typeof matching>,
  signal: AbortSignal,
  lookupDeadline: AbortSignal
) {
  const query = `${archive.project}@${archive.commit} — ${match.query}`;
  try {
    const bounded = AbortSignal.any([signal, lookupDeadline, AbortSignal.timeout(45_000)]);
    const address = new URL(`https://codeload.github.com/${archive.project}/tar.gz/${archive.commit}`);
    const { body, url } = await read(address, {
      maxBytes: archiveLimit,
      accept: 'application/gzip',
      signal: bounded,
      timeoutMs: 40_000,
    });
    if (url.href !== address.href || body.length > archiveLimit)
      throw new LookupUnavailable(
        'Lean archive response did not identify the pinned revision or exceeded its size limit.'
      );
    const { lean, observations, matched } = await scanArchive(archive, body, match, bounded);
    return result(archive.service, query, lean, observations, matched);
  } catch (error) {
    signal.throwIfAborted();
    return result(
      archive.service,
      query,
      [],
      [lookupDeadline.aborted ? 'The direct lookup time limit elapsed.' : errorText(error)]
    );
  }
}

async function coldHarvest(
  context: LookupContext,
  read: LeanReader,
  match: ReturnType<typeof matching>,
  signal: AbortSignal
) {
  const leads: ScoredLean[] = [],
    limitations: string[] = [];
  let matched = 0;
  for (const { artifact, relativePath } of context.priorLean) {
    try {
      const bytes = await read(artifact, fileLimit, signal);
      const candidates = leanFile(
        bytes.toString('utf8'),
        layout(relativePath, `/v2/artifacts/${artifact.id}`),
        match,
        false
      );
      matched += candidates.length;
      leads.push(...candidates.sort(byScore).slice(0, 2));
    } catch (error) {
      signal.throwIfAborted();
      limitations.push(`${relativePath}. ${errorText(error)}`);
    }
  }
  if (matched > leads.length)
    limitations.unshift(`Kept ${leads.length} of ${matched} declarations under per-file limits.`);
  return result(
    'ColdHarvest',
    `Earlier public Lean evidence for ${context.attempt.problem.target}`,
    leads,
    limitations,
    matched
  );
}

function linkedFile(url: URL) {
  const parts = url.pathname.split('/').slice(1);
  let file: string,
    repository: string | null = null,
    commit: string | null = null,
    content = url;
  if (url.hostname === 'github.com' && parts[2] === 'blob' && parts.length >= 5) {
    file = decodeURIComponent(parts.slice(4).join('/'));
    repository = `${github}/${parts[0]}/${parts[1]}`;
    commit = /^[a-f0-9]{40}$/.test(parts[3]!) ? parts[3]! : null;
    content = new URL(
      `https://raw.githubusercontent.com/${parts[0]}/${parts[1]}/${parts[3]}/${parts.slice(4).join('/')}`
    );
  } else if (url.hostname === 'raw.githubusercontent.com' && parts.length >= 4) {
    file = decodeURIComponent(parts.slice(3).join('/'));
    repository = `${github}/${parts[0]}/${parts[1]}`;
    commit = /^[a-f0-9]{40}$/.test(parts[2]!) ? parts[2]! : null;
  } else file = decodeURIComponent(parts.at(-1) ?? '');
  if (!file.toLowerCase().endsWith('.lean') || !safeRelativePathSchema.safeParse(file).success) return null;
  return { fields: layout(file, url.href, repository, commit), content };
}

function hrefs(html: string, page: URL): URL[] {
  const document = parse(html, { scriptingEnabled: true });
  const nodes: DefaultTreeAdapterTypes.Node[] = [document];
  const anchors: string[] = [];
  let declaredBase: string | undefined;
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('tagName' in node) {
      if (node.tagName === 'base' && node.namespaceURI === 'http://www.w3.org/1999/xhtml')
        declaredBase ??= node.attrs.find((attribute) => attribute.name === 'href')?.value;
      if (node.tagName === 'a') {
        const href = node.attrs.find((attribute) => attribute.name === 'href')?.value;
        if (href) anchors.push(href);
      }
    }
    if ('childNodes' in node)
      for (let index = node.childNodes.length - 1; index >= 0; index--) nodes.push(node.childNodes[index]!);
  }
  const base = declaredBase === undefined ? page : (URL.parse(declaredBase, page) ?? page);
  const links: URL[] = [];
  for (const anchor of anchors) {
    const url = publicReference(anchor, base);
    if (url?.pathname.toLowerCase().endsWith('.lean')) links.push(url);
    if (links.length === 30) break;
  }
  return links;
}

async function sourceLinks(
  context: LookupContext,
  read: LookupReader,
  match: ReturnType<typeof matching>,
  signal: AbortSignal
) {
  const leads: ScoredLean[] = [],
    limitations: string[] = [];
  let matched = 0;
  const pages = context.attempt.problem.sources.slice(0, 6);
  if (context.attempt.problem.sources.length > pages.length)
    limitations.push('Inspected the first six catalog sources.');
  const links = new Map<string, { url: URL; names: Set<string>; lines: Set<number> }>();
  const add = (url: URL, name?: string | null) => {
    const key = url.href.split('#')[0]!;
    const item = links.get(key) ?? { url: new URL(key), names: new Set<string>(), lines: new Set<number>() };
    if (name) item.names.add(name);
    const line = /^#L(\d+)(?:-L?\d+)?$/u.exec(url.hash);
    if (line) item.lines.add(Number(line[1]));
    links.set(key, item);
  };
  for (const lead of context.priorLeanLinks) {
    const url = publicReference(lead.url);
    if (url) add(url, lead.declaration);
  }
  for (const source of pages) {
    const address = publicReference(source.url);
    if (!address) {
      limitations.push('A catalog source was not a public HTTPS address.');
      continue;
    }
    if (address.pathname.toLowerCase().endsWith('.lean')) {
      add(address);
      continue;
    }
    try {
      const page = await read(address, {
        accept: 'text/html, application/xhtml+xml',
        maxBytes: 2 * 1024 * 1024,
        signal,
      });
      const contentType = page.headers['content-type'] ?? '';
      if (!/^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType))
        limitations.push(`No HTML link view for ${address.hostname}.`);
      else for (const link of hrefs(page.body.toString('utf8'), page.url)) add(link);
    } catch (error) {
      signal.throwIfAborted();
      limitations.push(`${address.hostname}: ${errorText(error)}`);
    }
  }
  if (links.size > 10) limitations.push('Inspected the first ten Lean links.');
  for (const hints of [...links.values()].slice(0, 10)) {
    const { url } = hints;
    try {
      const file = linkedFile(url);
      if (!file) {
        limitations.push(`${url.hostname}: a linked Lean path was unsupported.`);
        continue;
      }
      const response = await read(file.content, {
        accept: 'text/plain, application/octet-stream',
        maxBytes: fileLimit,
        signal,
      });
      const type = response.headers['content-type'] ?? '';
      if (
        /^(?:text\/html|application\/xhtml\+xml)\b/i.test(type) ||
        /^\s*<(?:!doctype\s+html|html|head|body|form)\b/i.test(response.body.subarray(0, 1024).toString('utf8'))
      )
        throw new LookupUnavailable('The linked file returned HTML without readable Lean source.');
      const candidates = leanFile(response.body.toString('utf8'), file.fields, match, true, hints);
      matched += candidates.length;
      leads.push(...candidates.sort(byScore).slice(0, 4));
    } catch (error) {
      signal.throwIfAborted();
      limitations.push(`${url.hostname}: ${errorText(error)}`);
    }
  }
  if (matched > leads.length)
    limitations.unshift(`Kept ${leads.length} of ${matched} declarations under per-file limits.`);
  return result(
    'Source links',
    `Lean links in catalog sources for ${context.attempt.problem.target}`,
    leads,
    limitations,
    matched
  );
}

export async function leanLookups(
  context: LookupContext,
  read: LookupReader,
  earlier: LeanReader,
  signal: AbortSignal,
  lookupDeadline: AbortSignal
) {
  const match = matching(context);
  const gathered = await Promise.all([
    coldHarvest(context, earlier, match, signal),
    sourceLinks(context, read, match, signal),
    (async () => {
      const archives = [];
      for (const archive of leanArchives)
        archives.push(await archiveLookup(archive, read, match, signal, lookupDeadline));
      return archives;
    })(),
  ]);
  return [gathered[0], gathered[1], ...gathered[2]];
}
