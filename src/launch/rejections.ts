// Client-go C: a submit rejection the model can act on. The contract names a failed check by a fixed rule code at a
// structural path, and a custom check of a whole object (`superRefine`) reports only that object's path: a scout
// whose two menu notes lacked a dated source was told just `(root): scout_menu_notes`. Here each rule is stated in
// plain words, and for every custom check the elements that break it are found again in the submitted value and
// named by their structural path. Only identifiers the task itself supplied (menu part IDs, offered targets, given
// findings and artifacts) are quoted; model text never is. The submissions log keeps only `{path, rule}`.
import { z } from 'zod';
import {
  candidateWorkTypeBound,
  leadSourceMatches,
  namedOutputCheckSchema,
  outputContextSchema,
  scoutRankingIssues,
  submissionReply,
  taskOutputSchema,
  transportPathKey,
} from '@coldharvest/contracts/go-v2';
import type { ValidationIssue } from './output.ts';
import { blockedEverywhereRule, controlCharacterRule, rescreenLeadsRule } from './output.ts';
import { keysAt, shapeAt } from './schema-shape.ts';

type Check = z.infer<typeof namedOutputCheckSchema>;
type Context = z.infer<typeof outputContextSchema>;
type Json = Record<string, any>;

/** Every rule the contract names, in plain words. Exhaustive: a new contract check fails the type check here. */
export const checkWords: Record<Check, string> = {
  candidate_original_source: 'a candidate needs at least one source with role original and a non-null locator.',
  candidate_asserted_source:
    'a refute_claim candidate needs a known as-of date and an original source with a title whose locator equals questionLocator, cited again with the same URL, locator and sourceId in documentedStatus.sources.',
  candidate_record_source:
    'a break_record candidate must use the baseline source locator as questionLocator, have a known as-of date, cite the baseline source exactly in sources and in documentedStatus.sources, and list the baseline holders as its authors in the same order.',
  candidate_record_lean: 'leanPlan is given exactly when leanEligible is true.',
  record_value_reduced:
    'an exact value is a signed rational in lowest terms: base-10 integers, a positive denominator, no common factor (write integers with denominator "1").',
  record_bound_direction: 'an upper_bound metric must minimize and a lower_bound metric must maximize.',
  record_parameters_unique: 'each problem parameter name occurs once.',
  record_screen_date: 'the standing record screen needs a known as-of date (precision other than unknown).',
  record_screen_evidence:
    'leanPlan is non-null exactly when leanEligible is true, and strongerValue and strongerSource are both given exactly when the status is superseded.',
  record_screen_binding:
    'a screen of a proposal (null targetVersionId) gives standingRecordScreen.candidateSha256; a screen of a selected version gives none.',
  candidate_unique:
    'within a candidate, topics, aliases, canonicalSourceIds, field keys and each source role/URL pair must be unique.',
  candidate_rating: 'difficulty equals selectionRating.stars (scout), or both are null (resolver).',
  candidate_bytes: 'one serialized candidate is at most 262,144 UTF-8 bytes.',
  related_target_distinction: 'a related target has a distinction exactly when its relation is distinct.',
  related_targets_unique: 'each related target number occurs once.',
  material_lead_resolution:
    'a blocked_everywhere lead has unavailable access and a null comparison; any other lead that is not unresolved needs full_text access and a comparison.',
  retrieval_unique: 'each material lead id occurs once, and each retrieved source role/URL pair occurs once.',
  material_lead_source:
    'a lead that is neither unresolved nor blocked_everywhere needs a source of the same role and identity (sourceId, else URL) in retrieval.sources.',
  different_statement_match: 'a source cited only by different_statement leads cannot have matchesExactStatement true.',
  scout_selection_rating: 'every scout candidate needs a selectionRating.',
  scout_candidates_distinct: 'scout candidates must have different statements.',
  scout_picks_distinct: 'each menu part is picked at most once.',
  novelty_sources: 'a verdict other than check_incomplete needs at least one retrieved source.',
  novelty_exact_lead:
    'prior_resolution_found needs a prior_resolution material lead whose source is a retrieved source matching the exact statement, or a known_result material lead where the grammar has one.',
  novelty_unresolved:
    'an unresolved lead (in unresolvedLeads or as a material lead) requires check_incomplete, and check_passed allows no prior_resolution or known_result lead.',
  novelty_known_result:
    'a known_result lead gives its reformulation and every other lead a null one; a screen gives at most one known_result lead, the one that settles the target most directly.',
  novelty_incomplete_reason:
    'check_incomplete needs an unresolved lead, an unresolved material lead, or a material lead with unavailable access other than blocked_everywhere.',
  novelty_finding_evidence: 'each finding id occurs once; its sourceIndices are distinct and name existing sources.',
  scout_menu_notes:
    'each menu note names a different menu part that is not picked; duplicate_of is used exactly when duplicateOfPartId is set, never to the part itself; heavily_attempted needs at least one source with a date.',
  novelty_check_prior_evidence: 'prior_found needs an accessible proof source of the same result or a stronger one.',
  novelty_check_verdict_evidence:
    'the verdict must agree with the evidence: an accessible proof of the same or a stronger result takes precedence and means prior_found; otherwise partial evidence means prior_partial, unless a material coverage gap makes the check inconclusive; no_prior_found allows no partial evidence.',
  novelty_check_coverage: 'no_prior_found and prior_partial allow no material coverage gap.',
  supplied_papers:
    'suppliedPapers has exactly one entry for each supplied row of the input’s papers, under its exact url; without such a row the report has no suppliedPapers field.',
  resolver_resolved:
    'resolved needs a candidate, no alternatives, and either an offered catalogChoice or retrieved sources.',
  resolver_unresolved:
    'ambiguous and insufficient need a null candidate and catalogChoice and a note; ambiguous also needs 1 to 4 alternatives.',
  resolver_no_rating: 'a resolver candidate has null difficulty and null selectionRating.',
  quick_screen_outcome:
    'the candidate is null exactly for no_target, and provisionally_eligible needs at least one retrieved source.',
  finding_shape:
    'a finding key is a label, not a UUID; historical_note is not allowed; failed_approach needs failureExplanation, computation needs checkedRange, obstacle needs obstacle; dependsOn, restates and evidencePaths have no repeats, and dependsOn and restates never name the finding itself.',
  solve_headline:
    'a solve needs headline: one or two plain sentences, at most 280 characters, saying what this attempt showed at its actual scope.',
  helper_lessons_unique:
    'helperLessons names each helper at most once, and gives each lesson line once: used or rejected, not both.',
  helper_lessons:
    'helperLessons names only the subfield helpers this solve was given, and only line numbers within each helper’s note.',
  solve_claim:
    'claim and claimKind are both null or both given, and standard_met or partial needs a claim or at least one finding.',
  finding_keys: 'each finding key occurs once in this result.',
  finding_graph:
    'every dependsOn/restates reference names a local finding key or a supplied finding UUID, with no cycle.',
  critique_shape: 'each given finding is reviewed once, and blocking_objection needs at least one objection.',
  compact_paths: 'every file named in files must be a file you produced in this session.',
  compact_bytes: 'the compact output exceeds its byte limit.',
  field_shape: 'the value does not have the shape the schema asks for at this path.',
  reference_binding: 'a reference must name something this task supplied or produced.',
  pre_attempt_metadata: 'preAttempt is null exactly when preAttemptUnavailable gives a reason.',
  output_bytes: 'the whole JSON output is over its byte limit; shorten text fields.',
  safe_path:
    'a path must be a safe relative POSIX path: no absolute path, empty, . or .. segment, backslash, reserved character, repository control directory or device name (Lean sources also end in .lean, with no hidden part or lakefile.lean).',
  verify_range: 'a range needs low at most high.',
  verify_paths: 'two files may not have the same or colliding paths.',
  verify_fidelity:
    'a statement review must also give targetVerdict, targetNote and every checklist item (quantifiers, domainsAndTypes, hypotheses, boundsAndConstants, edgeCases, junkValues), judged against the catalog problem.',
  verify_catalog_claim:
    'a statement review must also give catalogClaim: for targetVerdict stronger, whether the statement the claim implies for the catalog problem (its assertion, or its whole negation for a disproof) follows from the Lean type and from which conjuncts or steps ({follows, note}); null for any other targetVerdict.',
  preparation_known_result:
    'preparedPrompt may be null only with a knownResult, and only when the task says a known result ends the run; otherwise write the prompt. A knownResult cites its full-text source with role prior_art.',
  verify_scope:
    'the scope needs at least one omission or cited hypothesis with distinct binders; a scope review has one assessment per hypothesis, matches_scoped needs every assessment faithful, and a review with a scope cannot simply match.',
};

/** The client's own rules and Zod's standard issue codes, in plain words. */
const otherWords: Record<string, string> = {
  input_references:
    'the output must be bound to what this task supplied: its target version, offered targets, menu parts, findings and files.',
  selected_fields: 'a candidate may use only the fields selected for this task.',
  [rescreenLeadsRule]: 'a re-screen keeps every material lead of the screen it continues: same id, role and source.',
  [blockedEverywhereRule]:
    'a blocked_everywhere lead must be a source every provider of this role is recorded as blocked from.',
  [controlCharacterRule]:
    'this text holds a control character, usually a LaTeX command written with one backslash in the tool call’s JSON (\\frac is read as a form feed and "rac", \\beta as a backspace and "eta"). Write every LaTeX backslash as two backslashes in the JSON (\\\\frac, \\\\beta) and submit again.',
  // Zod reports a required key that is absent as invalid_type too.
  invalid_type: 'the value is missing or has the wrong type here.',
  invalid_value: 'the value is not one of the allowed values here.',
  invalid_union: 'the value matches none of the allowed forms here.',
  invalid_format: 'the value does not have the required format here.',
  invalid_key: 'a key is not allowed here.',
  invalid_element: 'an element is not allowed here.',
  unrecognized_keys: 'the object has a key the schema does not allow; remove it.',
  too_big: 'the value is too long or too large here.',
  too_small: 'the value is too short, too small or missing items here.',
  not_multiple_of: 'the number is not an allowed multiple here.',
  custom: 'the value breaks a rule at this path.',
  // go-v2.27 (S1): a ranked scout's estimates and the significance-first rule.
  scout_estimate: 'every verdict gives your difficulty estimate (stars, 1 to 5) and whether the statement is usable.',
  pick_stars: 'a pick is rated 1 to 4 stars, and its verdict repeats the same stars.',
  unusable_pick: 'a part whose own verdict says usableStatement false cannot be picked.',
  significance_first:
    'rank by significance first: a pick may follow a more significant menu entry only if that entry is picked ahead of it, rated 4 or 5 stars, or ruled out.',
};
/** go-v2.27 (S1): the rules whose located corrections the contract's own ranking check gives. */
const rankingRules = new Set(['scout_estimate', 'pick_stars', 'unusable_pick', 'significance_first']);
/**
 * A ranked scout's corrections for a repair turn, one line each (`path: detail`), from the refused output as it was
 * normalized and read. Empty when it is not a ranked scout's.
 */
export function rankingCorrections(output: unknown, context: Context | undefined): string[] {
  if (!context?.inventorySignificance) return [];
  return rankingFindings(output, context).map(({ path, detail }) => `${path}: ${detail}`);
}
/** A ranked scout's corrections, each with its path and a detail that names only menu part IDs. */
function rankingFindings(v: unknown, c: Context | undefined): (Located & { rule: string })[] {
  if (!c?.inventorySignificance) return [];
  // Only an output the scout's schema reads is checked, as the contract checks it.
  const read = taskOutputSchema.safeParse(v);
  if (!read.success) return [];
  try {
    return scoutRankingIssues(read.data, c).map(({ path, rule, detail }) => ({
      path,
      rule,
      detail,
    }));
  } catch {
    return [];
  }
}

export function ruleWords(rule: string): string | null {
  return namedOutputCheckSchema.safeParse(rule).success ? checkWords[rule as Check] : (otherWords[rule] ?? null);
}

const pathParts = (path: string): (string | number)[] =>
  path === '(root)' ? [] : path.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part));
const pathOf = (base: string, ...rest: (string | number)[]) =>
  [...(base === '(root)' ? [] : [base]), ...rest.map(String)].join('.') || '(root)';
function at(value: unknown, parts: readonly (string | number)[]): unknown {
  let node: any = value;
  for (const part of parts) {
    if (node === null || typeof node !== 'object') return undefined;
    node = node[part];
  }
  return node;
}
const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
/** Indices whose key occurred at an earlier index. */
const repeats = (keys: readonly unknown[]) => {
  const seen = new Set<string>();
  return keys.flatMap((key, index) => {
    const text = JSON.stringify(key);
    if (seen.has(text)) return [index];
    seen.add(text);
    return [];
  });
};
const isId = (value: unknown) =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
/** A supplied identifier, quoted; anything else is model text and is left out. */
const quoted = (value: unknown, supplied: readonly string[] | undefined) =>
  typeof value === 'string' && supplied?.includes(value) ? ` "${value}"` : '';
const sameSource = (a: unknown, b: unknown) => {
  try {
    return leadSourceMatches(a as never, b as never);
  } catch {
    return false;
  }
};

type Located = { path: string; detail: string };
type Locator = (object: Json, base: string, context: Context | undefined, root: Json) => Located[];

const menuNoteLabel = (base: string, index: number, note: Json, context: Context | undefined) => {
  const id = quoted(note?.partId, context?.inventoryPartIds);
  return `${pathOf(base, 'outcome', 'menuNotes', index)}${id ? ` (partId${id})` : ''}`;
};

function candidateFindings(c: Json, base: string): Located[] {
  const out: Located[] = [];
  const lists: [string, unknown[]][] = [
    ['topics', list(c.topics)],
    ['aliases', list(c.aliases)],
    ['canonicalSourceIds', list(c.canonicalSourceIds)],
    ['fields', list(c.fields).map((f) => f?.key)],
    ['sources', list(c.sources).map((s) => `${s?.role} ${s?.url}`)],
  ];
  for (const [name, values] of lists)
    for (const index of repeats(values))
      out.push({
        path: pathOf(base, name, index),
        detail: `repeats an earlier ${name === 'sources' ? 'role/URL pair' : 'entry'}; remove it.`,
      });
  return out;
}

function retrievalFindings(r: Json, base: string, rule: Check): Located[] {
  const leads = list(r.materialLeads);
  const sources = list(r.sources);
  if (rule === 'retrieval_unique')
    return [
      ...repeats(leads.map((l) => l?.id)).map((i) => ({
        path: pathOf(base, 'materialLeads', i, 'id'),
        detail: 'repeats an earlier lead id.',
      })),
      ...repeats(sources.map((s) => `${s?.role} ${s?.url}`)).map((i) => ({
        path: pathOf(base, 'sources', i),
        detail: 'repeats an earlier source role/URL pair.',
      })),
    ];
  if (rule === 'material_lead_source')
    return leads.flatMap((l, i) =>
      l?.disposition !== 'unresolved' &&
      l?.disposition !== 'blocked_everywhere' &&
      !sources.some((s) => s?.role === l?.source?.role && sameSource(s, l?.source))
        ? [
            {
              path: pathOf(base, 'materialLeads', i, 'source'),
              detail: `a ${l?.disposition} lead whose source (role ${l?.source?.role}) is not in ${pathOf(base, 'sources')}; add it there with the same role, or make the lead unresolved.`,
            },
          ]
        : []
    );
  // different_statement_match
  return sources.flatMap((s, i) => {
    const matching = leads.filter(
      (l) =>
        l?.source?.role === s?.role &&
        (l?.source?.url === s?.url ||
          ((s?.sourceId != null || l?.source?.sourceId != null) && sameSource(s, l?.source)))
    );
    return matching.length &&
      matching.every((l) => l?.disposition === 'different_statement') &&
      s?.matchesExactStatement
      ? [
          {
            path: pathOf(base, 'sources', i, 'matchesExactStatement'),
            detail: 'is true, but every lead citing this source says different_statement.',
          },
        ]
      : [];
  });
}

function referenceFindings(v: Json, c: Context | undefined): Located[] {
  if (!c) return [];
  const out: Located[] = [];
  if ('targetVersionId' in v && v.targetVersionId !== c.targetVersionId)
    out.push({
      path: 'targetVersionId',
      detail:
        c.targetVersionId === null
          ? 'must be null for this task.'
          : `must be "${c.targetVersionId}", this task's target version.`,
    });
  if (v.kind === 'novelty' && (v.standingRecordScreen?.candidateSha256 ?? undefined) !== c.recordCandidateSha256)
    out.push({
      path: 'standingRecordScreen.candidateSha256',
      detail: c.recordCandidateSha256
        ? `must be "${c.recordCandidateSha256}".`
        : 'must be absent or null for this task.',
    });
  if (v.kind === 'target_resolution' && v.catalogChoice != null && !c.offeredTargetIds.includes(v.catalogChoice))
    out.push({ path: 'catalogChoice', detail: 'is not one of the offered catalog targets.' });
  if (v.kind === 'scout' && v.outcome?.kind !== 'candidates') {
    const menu = c.inventoryPartIds;
    const verdicts = list(v.outcome?.verdicts);
    const picks = v.outcome?.kind === 'inventory_picks' ? list(v.outcome.picks) : [];
    if (!menu && v.outcome?.kind === 'inventory_picks')
      out.push({ path: 'outcome.kind', detail: 'this task searches; it has no menu, so it cannot answer with picks.' });
    picks.forEach((pick, i) => {
      if (menu && !menu.includes(pick?.partId))
        out.push({ path: `outcome.picks.${i}.partId`, detail: 'is not a part of this task’s menu.' });
    });
    if (c.requireInventoryTriage && menu) {
      const picked = new Set(picks.map((p) => p?.partId));
      verdicts.forEach((item, i) => {
        if (item?.crowding === 'solved_elsewhere' && picked.has(item.partId))
          out.push({
            path: `outcome.verdicts.${i}.crowding`,
            detail: `solved_elsewhere for a part you also picked${quoted(item.partId, menu)}; drop the pick or change the assessment.`,
          });
      });
      const cited = new Set(list(v.retrieval?.sources).map((s) => s?.url));
      verdicts.forEach((item, i) => {
        if (item?.source && !cited.has(item.source.url))
          out.push({ path: `outcome.verdicts.${i}.source`, detail: 'cites a URL that is not in retrieval.sources.' });
      });
      if (!v.outcome?.rankingSummary) out.push({ path: 'outcome.rankingSummary', detail: 'is required for a menu.' });
      const assessed = new Set(verdicts.map((item) => item?.partId));
      for (const id of menu.filter((part) => !assessed.has(part)).slice(0, 20))
        out.push({ path: 'outcome.verdicts', detail: `has no verdict for menu part "${id}"; assess every part once.` });
      verdicts.forEach((item, i) => {
        if (!menu.includes(item?.partId))
          out.push({ path: `outcome.verdicts.${i}.partId`, detail: 'is not a part of this task’s menu.' });
      });
      for (const i of repeats(verdicts.map((item) => item?.partId)))
        out.push({ path: `outcome.verdicts.${i}.partId`, detail: 'assesses a part already assessed.' });
    } else if ((!menu || c.requireInventoryTriage === false) && (verdicts.length || v.outcome?.rankingSummary))
      out.push({
        path: verdicts.length ? 'outcome.verdicts' : 'outcome.rankingSummary',
        detail: 'must be empty (verdicts) and null (rankingSummary) for this task.',
      });
    if (list(v.outcome?.menuNotes).length && !menu)
      out.push({ path: 'outcome.menuNotes', detail: 'this task has no menu; leave menuNotes out.' });
    else
      list(v.outcome?.menuNotes).forEach((note, i) => {
        if (!menu?.includes(note?.partId))
          out.push({ path: `outcome.menuNotes.${i}.partId`, detail: 'is not a part of this task’s menu.' });
        else if (note?.duplicateOfPartId && !menu.includes(note.duplicateOfPartId))
          out.push({ path: `outcome.menuNotes.${i}.duplicateOfPartId`, detail: 'is not a part of this task’s menu.' });
      });
  } else if (v.kind === 'scout' && v.outcome?.kind === 'candidates') {
    if (c.inventoryPartIds)
      out.push({ path: 'outcome.kind', detail: 'this task ranks a menu: answer with inventory_picks or no_target.' });
    else
      list(v.outcome.candidates).forEach((candidate, i) => {
        if (!candidateWorkTypeBound(candidate?.workType, c.selectedWorkTypeKeys))
          out.push({ path: `outcome.candidates.${i}.workType`, detail: 'is not a work type selected for this task.' });
        list(candidate?.fields).forEach((field, j) => {
          if (!c.selectedFieldKeys.includes(field?.key))
            out.push({
              path: `outcome.candidates.${i}.fields.${j}.key`,
              detail: 'is not a field selected for this task.',
            });
        });
      });
  } else if ((v.kind === 'quick_screen' || v.kind === 'target_resolution') && v.candidate) {
    if (!candidateWorkTypeBound(v.candidate.workType, c.selectedWorkTypeKeys))
      out.push({ path: 'candidate.workType', detail: 'is not a work type selected for this task.' });
    list(v.candidate.fields).forEach((field, j) => {
      if (!c.selectedFieldKeys.includes(field?.key))
        out.push({ path: `candidate.fields.${j}.key`, detail: 'is not a field selected for this task.' });
    });
  }
  if (v.kind === 'solve') {
    if (v.snapshotId !== c.snapshotId) out.push({ path: 'snapshotId', detail: `must be "${c.snapshotId}".` });
    list(v.standingRecordResult?.evidencePaths).forEach((p, i) => {
      if (!c.producedPaths.includes(p))
        out.push({ path: `standingRecordResult.evidencePaths.${i}`, detail: 'is not a file you produced.' });
    });
    const local = new Set(list(v.findings).map((f) => f?.key));
    list(v.findings).forEach((f, i) => {
      list(f?.evidenceArtifactIds).forEach((id, j) => {
        if (!c.artifactIds.includes(id))
          out.push({ path: `findings.${i}.evidenceArtifactIds.${j}`, detail: 'is not a supplied artifact.' });
      });
      list(f?.evidencePaths).forEach((p, j) => {
        if (!c.producedPaths.includes(p))
          out.push({ path: `findings.${i}.evidencePaths.${j}`, detail: 'is not a file you produced.' });
      });
      for (const name of ['dependsOn', 'restates'])
        list(f?.[name]).forEach((ref, j) => {
          if (!local.has(ref) && !c.findingIds.includes(ref))
            out.push({
              path: `findings.${i}.${name}.${j}`,
              detail: 'names neither a finding of this result nor a supplied finding.',
            });
        });
    });
  }
  if (v.kind === 'critique') {
    if (v.resultRevisionId !== c.resultRevisionId)
      out.push({ path: 'resultRevisionId', detail: `must be "${c.resultRevisionId}".` });
    if (v.snapshotId !== c.snapshotId) out.push({ path: 'snapshotId', detail: `must be "${c.snapshotId}".` });
    const reviewed = list(v.findings).map((f) => f?.findingId);
    list(v.findings).forEach((f, i) => {
      if (!c.findingIds.includes(f?.findingId))
        out.push({ path: `findings.${i}.findingId`, detail: 'is not one of the findings given to review.' });
    });
    for (const id of c.findingIds.filter((given) => !reviewed.includes(given)).slice(0, 20))
      out.push({ path: 'findings', detail: `has no review of finding "${id}"; review every given finding once.` });
  }
  if (v.kind === 'solve_preparation' && v.preparedPrompt !== null && !c.artifactIds.includes(v.preparedPrompt?.id))
    out.push({ path: 'preparedPrompt.id', detail: 'is not the supplied prepared-prompt artifact.' });
  return out;
}

/** Paths that repeat an earlier one, or sit under another as if it were a directory (the contract's `pathsCollide`). */
function collisions(paths: unknown[], base: string): Located[] {
  const keys = paths.map((p) => (typeof p === 'string' ? transportPathKey(p) : ''));
  return keys.flatMap((key, i) => {
    const earlier = keys.findIndex((other, j) => j !== i && (other === key ? j < i : key.startsWith(`${other}/`)));
    return earlier === -1
      ? []
      : [
          {
            path: pathOf(base, i),
            detail:
              keys[earlier] === key
                ? `names the same file as ${pathOf(base, earlier)}.`
                : `is inside ${pathOf(base, earlier)}, which is a file; a path cannot be both.`,
          },
        ];
  });
}

/** For each custom check, the elements of the object at the issue's path that break it. */
const locators: Partial<Record<Check | 'input_references', Locator>> = {
  scout_menu_notes: (v, base, context) => {
    // The client's own refusal of notes from a scout whose pinned output form predates them.
    if (Array.isArray(v)) return [{ path: base, detail: 'this task’s output form has no menuNotes; leave them out.' }];
    const picked = new Set(v.outcome?.kind === 'inventory_picks' ? list(v.outcome.picks).map((p) => p?.partId) : []);
    const notes = list(v.outcome?.menuNotes);
    const repeated = new Set(repeats(notes.map((n) => n?.partId)));
    return notes.flatMap((n, i) => {
      const why: string[] = [];
      if (repeated.has(i)) why.push('another note already names this part; give each part one note');
      if (picked.has(n?.partId)) why.push('this part is also picked; a picked part gets no note');
      if ((n?.duplicateOfPartId != null) !== (n?.disposition === 'duplicate_of'))
        why.push(
          n?.disposition === 'duplicate_of'
            ? 'duplicate_of needs duplicateOfPartId'
            : 'duplicateOfPartId is set but the disposition is not duplicate_of; set it to null'
        );
      if (n?.duplicateOfPartId != null && n.duplicateOfPartId === n?.partId)
        why.push('duplicateOfPartId names the part itself');
      if (n?.disposition === 'heavily_attempted' && !list(n?.sources).some((s) => s?.date))
        why.push(
          `heavily_attempted needs at least one source with a date (YYYY-MM-DD), and ${list(n?.sources).length ? `none of its ${list(n.sources).length} sources has one` : 'it has no source'}; date a source, or use another disposition`
        );
      return why.length ? [{ path: menuNoteLabel(base, i, n, context), detail: `${why.join('; ')}.` }] : [];
    });
  },
  scout_picks_distinct: (v, base, context) =>
    repeats(list(v.outcome?.picks).map((p) => p?.partId)).map((i) => ({
      path: pathOf(base, 'outcome', 'picks', i, 'partId'),
      detail: `picks${quoted(v.outcome.picks[i]?.partId, context?.inventoryPartIds) || ' a part'} again; pick each part once.`,
    })),
  scout_selection_rating: (v, base) =>
    list(v.outcome?.candidates).flatMap((c, i) =>
      c?.selectionRating === null
        ? [
            {
              path: pathOf(base, 'outcome', 'candidates', i, 'selectionRating'),
              detail: 'is null; rate the candidate.',
            },
          ]
        : []
    ),
  scout_candidates_distinct: (v, base) =>
    repeats(list(v.outcome?.candidates).map((c) => c?.statement)).map((i) => ({
      path: pathOf(base, 'outcome', 'candidates', i, 'statement'),
      detail: 'repeats an earlier candidate’s statement; drop or merge it.',
    })),
  related_targets_unique: (c, base) =>
    repeats(list(c.relatedTargets).map((r) => String(r?.targetNo))).map((i) => ({
      path: pathOf(base, 'relatedTargets', i, 'targetNo'),
      detail: 'repeats an earlier target number.',
    })),
  candidate_unique: (c, base) => candidateFindings(c, base),
  candidate_original_source: (c, base) => [
    {
      path: pathOf(base, 'sources'),
      detail: list(c.sources).some((s) => s?.role === 'original')
        ? 'every original source has a null locator; give the original source its locator.'
        : 'has no source with role original; add the original source with its locator.',
    },
  ],
  candidate_rating: (c, base) => [
    {
      path: pathOf(base, 'difficulty'),
      detail: `is ${JSON.stringify(c.difficulty ?? null)} but selectionRating.stars is ${JSON.stringify(c.selectionRating?.stars ?? null)}; make them equal (or both null for a resolver).`,
    },
  ],
  candidate_record_lean: (c, base) => [
    {
      path: pathOf(base, c.leanEligible === true ? 'leanPlan' : 'leanEligible'),
      detail:
        c.leanEligible === true
          ? 'leanEligible is true, so a leanPlan is required.'
          : 'a leanPlan is given, so leanEligible must be true (or leave the plan out).',
    },
  ],
  retrieval_unique: (r, base) => retrievalFindings(r, base, 'retrieval_unique'),
  material_lead_source: (r, base) => retrievalFindings(r, base, 'material_lead_source'),
  different_statement_match: (r, base) => retrievalFindings(r, base, 'different_statement_match'),
  novelty_unresolved: (v, base) => {
    const r = v.retrieval ?? {};
    const out: Located[] = [];
    if (v.verdict !== 'check_incomplete') {
      if (list(r.unresolvedLeads).length)
        out.push({
          path: pathOf(base, 'retrieval', 'unresolvedLeads'),
          detail: `has ${list(r.unresolvedLeads).length}; with these the verdict must be check_incomplete.`,
        });
      list(r.materialLeads).forEach((l, i) => {
        if (l?.disposition === 'unresolved')
          out.push({
            path: pathOf(base, 'retrieval', 'materialLeads', i, 'disposition'),
            detail: 'is unresolved; resolve it or answer check_incomplete.',
          });
      });
    }
    if (v.verdict === 'check_passed')
      list(r.materialLeads).forEach((l, i) => {
        if (l?.disposition === 'prior_resolution' || l?.disposition === 'known_result')
          out.push({
            path: pathOf(base, 'retrieval', 'materialLeads', i, 'disposition'),
            detail: `is ${l.disposition}, which check_passed does not allow.`,
          });
      });
    return out;
  },
  // go-v2.64: at a lead, its reformulation against its disposition; at the output, each known_result lead after the
  // first.
  novelty_known_result: (v, base) => {
    if (!('retrieval' in v))
      return (v.disposition === 'known_result') === (v.reformulation != null)
        ? []
        : [
            {
              path: pathOf(base, 'reformulation'),
              detail:
                v.disposition === 'known_result'
                  ? 'is missing; a known_result lead states how its result settles the target.'
                  : `is given but the disposition is ${JSON.stringify(v.disposition ?? null)}; set it to null.`,
            },
          ];
    const leads = list(v.retrieval?.materialLeads);
    return leads
      .flatMap((l, i) => (l?.disposition === 'known_result' ? [i] : []))
      .slice(1)
      .map((i) => ({
        path: pathOf(base, 'retrieval', 'materialLeads', i, 'disposition'),
        detail: 'is a second known_result lead; keep only the one that settles the target most directly.',
      }));
  },
  // go-v2.64: at the known result, its source's role; at the output, the missing prompt.
  preparation_known_result: (v, base) =>
    !('kind' in v)
      ? [{ path: pathOf(base, 'source', 'role'), detail: 'must be prior_art.' }]
      : v.preparedPrompt === null && v.knownResult == null
        ? [{ path: pathOf(base, 'preparedPrompt'), detail: 'is null without a knownResult; write the prompt.' }]
        : [],
  finding_keys: (v, base) =>
    repeats(list(v.findings).map((f) => f?.key)).map((i) => ({
      path: pathOf(base, 'findings', i, 'key'),
      detail: 'repeats an earlier finding key.',
    })),
  finding_graph: (v, base, context) => {
    const findings = list(v.findings);
    const keys = new Map(findings.map((f, i) => [f?.key, i]));
    const out: Located[] = [];
    findings.forEach((f, i) => {
      for (const name of ['dependsOn', 'restates'])
        list(f?.[name]).forEach((ref, j) => {
          if (!keys.has(ref) && !isId(ref))
            out.push({ path: pathOf(base, 'findings', i, name, j), detail: 'names no finding of this result.' });
          else if (!keys.has(ref) && context && !context.findingIds.includes(ref))
            out.push({ path: pathOf(base, 'findings', i, name, j), detail: 'is not a supplied finding.' });
        });
    });
    // A cycle: a finding whose references lead back to it.
    const refs = (i: number) => [...list(findings[i]?.dependsOn), ...list(findings[i]?.restates)];
    const cyclic = (start: number) => {
      const stack = refs(start);
      const seen = new Set<number>();
      while (stack.length) {
        const next = keys.get(stack.pop());
        if (next === undefined || seen.has(next)) continue;
        if (next === start) return true;
        seen.add(next);
        stack.push(...refs(next));
      }
      return false;
    };
    findings.forEach((_, i) => {
      if (cyclic(i)) out.push({ path: pathOf(base, 'findings', i), detail: 'depends on itself through a cycle.' });
    });
    return out;
  },
  critique_shape: (v, base) => [
    ...repeats(list(v.findings).map((f) => f?.findingId)).map((i) => ({
      path: pathOf(base, 'findings', i, 'findingId'),
      detail: 'reviews a finding already reviewed.',
    })),
    ...(v.verdict === 'blocking_objection' && !list(v.objections).length
      ? [{ path: pathOf(base, 'objections'), detail: 'is empty, but the verdict is blocking_objection.' }]
      : []),
  ],
  input_references: (v, base, context) => (base === '(root)' ? referenceFindings(v, context) : []),
  record_parameters_unique: (problem, base) =>
    repeats(list(problem.parameters).map((p) => p?.name)).map((i) => ({
      path: pathOf(base, 'parameters', i, 'name'),
      detail: 'repeats an earlier parameter name.',
    })),
  verify_paths: (v, base) => collisions(list(v.files), pathOf(base, 'files')),
  novelty_finding_evidence: (findings, base, _context, root) => {
    if (!Array.isArray(findings)) return [];
    const sources = list(root?.sources);
    const out: Located[] = repeats(findings.map((f) => f?.findingId)).map((i) => ({
      path: pathOf(base, i, 'findingId'),
      detail: 'repeats an earlier finding.',
    }));
    findings.forEach((f, i) => {
      const indices = list(f?.sourceIndices);
      for (const j of repeats(indices))
        out.push({ path: pathOf(base, i, 'sourceIndices', j), detail: 'repeats an index.' });
      indices.forEach((index, j) => {
        if (index >= sources.length)
          out.push({
            path: pathOf(base, i, 'sourceIndices', j),
            detail: `is ${index}, but sources has ${sources.length}.`,
          });
      });
      // Client #48 (go-v2.29): a known finding citing only blocked sources is no longer refused.
    });
    return out;
  },
};

const noFiles =
  'files must name at least one file you produced in this session. Write your evidence to a file in the workspace, list its relative path in files and submit again.';
const detailLimit = 24;
const replyLimit = 16 * 1024;
/** #179 W8n: the rules whose line also gives the shape the grammar expects at the path. */
const shapedRules = new Set(['invalid_type', 'invalid_value', 'invalid_union']);
/**
 * What the grammar expects at an issue's path, for a model that cannot read the grammar itself (Codex's code mode
 * declares a submit tool's deeper parts as `unknown`): the shape, or the allowed keys of an object. Null when the
 * rule is not about the value's form or the grammar has nothing at the path.
 */
function expected(issue: ValidationIssue, grammar: unknown, value: unknown): string | null {
  if (grammar === undefined) return null;
  // The submitted value narrows a union to the forms it fits (a candidate's own workType).
  const submitted = value ?? undefined;
  if (issue.rule === 'unrecognized_keys') {
    const keys = keysAt(grammar, issue.path, submitted);
    return keys ? `Allowed keys: ${keys.join(', ')}.` : null;
  }
  if (!shapedRules.has(issue.rule)) return null;
  const shape = shapeAt(grammar, issue.path, 600, submitted);
  return shape ? `Expected: ${shape}` : null;
}

/**
 * The submit tool's text for a verdict: `accepted`, or `rejected` with one line per issue (its path, rule and the
 * rule in plain words) and, under it, each offending element the client could find again in the submitted value.
 * Every issue's path and rule are always given, as the contract's own reply gives them; the plain words and then the
 * element lines take what is left of a 16 KiB UTF-8 budget, whole lines only. Given the role's grammar, a type,
 * value or form issue's line also says what is expected there, and an unknown key's line the keys allowed (#179
 * W8n), while every line still fits with them; otherwise the lines carry the plain words alone.
 */
export function explainedReply(
  issues: readonly ValidationIssue[],
  value: unknown,
  context?: Context,
  grammar?: unknown
): string {
  if (!issues.length) return submissionReply({ accepted: true, issues: [] });
  const size = (line: string) => Buffer.byteLength(line) + 1;
  const entries = issues.map((issue) => {
    // #147: a solve's file list may not be empty, which the rule's general words do not say.
    const words = issue.path === 'files' && issue.rule === 'too_small' ? noFiles : ruleWords(issue.rule);
    const locate = locators[issue.rule as keyof typeof locators];
    const object = at(value, pathParts(issue.path));
    let found: Located[] = rankingRules.has(issue.rule)
      ? rankingFindings(value, context)
          .filter((item) => item.path === issue.path && item.rule === issue.rule)
          .map(({ path, detail }) => ({ path, detail }))
      : [];
    if (locate && object !== null && typeof object === 'object')
      try {
        found = locate(object as Json, issue.path, context, value as Json);
      } catch {
        found = [];
      }
    const plain = `${issue.path}: ${issue.rule}`;
    const worded = words ? `${plain} — ${words}` : plain;
    const shape = expected(issue, grammar, value);
    return { plain, worded: shape ? `${worded} ${shape}` : worded, short: worded, found };
  });
  // Room for one `…and N more not shown.` line per issue is kept back first, so that the form chosen below still
  // leaves it.
  let budget = replyLimit - size('rejected') - entries.length * 40;
  const total = (line: (entry: (typeof entries)[number]) => string) =>
    entries.reduce((sum, entry) => sum + size(line(entry)), 0);
  // The richest lines that fit: with the expected shapes, then the plain words alone, then path and rule.
  const line =
    [(entry: (typeof entries)[number]) => entry.worded, (entry: (typeof entries)[number]) => entry.short].find(
      (form) => total(form) <= budget
    ) ?? ((entry: (typeof entries)[number]) => entry.plain);
  budget -= total(line);
  const lines = ['rejected'];
  for (const entry of entries) {
    lines.push(line(entry));
    let left = 0;
    for (const [index, item] of entry.found.entries()) {
      const line = `  ${item.path}: ${item.detail}`;
      if (index >= detailLimit || size(line) > budget) {
        left = entry.found.length - index;
        break;
      }
      lines.push(line);
      budget -= size(line);
    }
    if (left) {
      const more = `  …and ${left} more not shown.`;
      lines.push(more);
    }
  }
  return lines.join('\n');
}
