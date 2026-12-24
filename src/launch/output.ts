import { helperLessonSchema } from '@coldharvest/contracts/go-v2';
// What a go-v2 model is asked to return, and how a returned value is read (#57 R1).
//
// The delivery schemas name things only the application knows: a solve's snapshot and a preparation's
// uploaded prompt. The model-facing output leaves those out, and the client binds them after capture.
// Reading a returned value normalizes first (R1a), then validates in full. Diagnostics are schema paths and
// rule names only: no returned text ever enters one (R1d).
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  compactSolveBeforeHeadlineSchema,
  compactSolveHeadlineGrammarSchema,
  compactSolveLessonsGrammarSchema,
  supportsHelperLessons,
  compactSolveOutputSchema,
  revisionOutputChecks,
  supportsResultHeadline,
  supportsKnownResult,
  preparationKnownResultSchema,
  httpUrlSchema,
  idSchema,
  judgesSuppliedPapers,
  modelOutputGrammar,
  difficultyAnchors,
  supportsDifficulty,
  supportsNativeApiKeys,
  storedContractRevisionSchema,
  researchContractRevision,
  type PostSolveNoveltyOutput,
  namedOutputCheckSchema,
  checkOutputReferences,
  outputBindingIssues,
  taskOutputSchema,
  targetCardSchema,
  outputContextSchema,
  refuteClaimWorkType,
  breakRecordWorkType,
  standingRecordSchema,
  outputInstructions,
  outputSchemas,
  outputValidationIssues,
  taskRoleSchema,
  transportLimits,
  validationIssueSchema,
  type ExecutionProfile,
  leadSourceMatches,
  canonicalSourceKey,
  sourceKey,
} from '@coldharvest/contracts/go-v2';

export type TaskRole = z.infer<typeof taskRoleSchema>;
export type ValidationIssue = z.infer<typeof validationIssueSchema>;
type HelperLesson = { helperId: string; used: readonly number[]; rejected: readonly { lesson: number }[] };
export type OutputContext = z.infer<typeof outputContextSchema>;
/** Local validation metadata copied from the acknowledged resolver input, not a contract revision. */
export const catalogTargetsSchema = z.array(targetCardSchema);
export type CatalogTarget = z.infer<typeof targetCardSchema>;
/**
 * go-v2.2 (#67 H05): a candidate's source may state its work's identifier; the catalog stores and shows a source
 * without it, so a status is compared as the catalog holds it, as the service compares it.
 */
const catalogStatus = <T extends { sources: readonly object[] }>(status: T) => ({
  ...status,
  sources: status.sources.map((source) => {
    const { sourceId: _sourceId, ...rest } = source as { sourceId?: unknown };
    return rest;
  }),
});
function catalogIssues(
  value: z.infer<typeof taskOutputSchema>,
  cards: readonly CatalogTarget[],
  namedTargets: readonly number[] = []
): ValidationIssue[] {
  if (value.kind !== 'target_resolution' || !value.candidate) return [];
  // Server #67 H06: a new target names every offered target the participant named by number.
  if (!value.catalogChoice) {
    const candidate = value.candidate;
    const unnamed = namedTargets.find(
      (number) =>
        cards.some((card) => card.targetNo === number) &&
        !candidate.relatedTargets.some((related) => related.targetNo === number)
    );
    if (unnamed !== undefined) return [{ path: 'candidate.relatedTargets', rule: 'input_references' }];
  }
  // Server #67 H06: a resolver relates its candidate only to catalog targets it was offered, and not to the one it
  // chooses (it is refused on delivery otherwise); named here, the model can correct it.
  const unoffered = value.candidate.relatedTargets.findIndex(
    (related) => !cards.some((card) => card.targetNo === related.targetNo && card.targetId !== value.catalogChoice)
  );
  if (unoffered >= 0) return [{ path: `candidate.relatedTargets.${unoffered}.targetNo`, rule: 'input_references' }];
  if (!value.catalogChoice) return [];
  const card = cards.find((entry) => entry.targetId === value.catalogChoice);
  if (!card) return [{ path: 'catalogChoice', rule: 'input_references' }];
  const candidate = value.candidate;
  if (!card.solveReady)
    return card.workType === refuteClaimWorkType || card.workType === breakRecordWorkType
      ? [{ path: 'catalogChoice', rule: 'input_references' }]
      : completionIssues(value, candidate, card);
  // Choosing a catalog entry pins the shown scientific question and its documented status. These
  // are the server's existing checks, now reported while the model can still correct its submission.
  const same: [string, boolean][] = [
    ['workType', candidate.workType === card.workType],
    ['statement', candidate.statement === card.typeDetails.statementMarkdown],
    ['assumptions', candidate.assumptions === card.typeDetails.assumptionsMarkdown],
    ['resolutionCriteria', candidate.resolutionCriteria === card.typeDetails.resolutionCriteriaMarkdown],
    ['successStandard', candidate.successStandard === card.successStandard],
    ['scope', card.scope === null || candidate.scope === card.scope],
    ['questionLocator', card.questionLocator === null || candidate.questionLocator === card.questionLocator],
    [
      'documentedStatus',
      card.documentedStatus.sources.length === 0 ||
        isDeepStrictEqual(
          {
            ...catalogStatus(candidate.documentedStatus),
            asOf: { ...candidate.documentedStatus.asOf, originalText: null },
          },
          { ...catalogStatus(card.documentedStatus), asOf: { ...card.documentedStatus.asOf, originalText: null } }
        ),
    ],
  ];
  // A catalog card shows display sources. The server verifies the original's retained edition identity.
  if (candidate.workType === refuteClaimWorkType)
    same.push(['sourceVersion', candidate.sourceVersion === card.typeDetails.sourceVersion]);
  if (candidate.workType === breakRecordWorkType) {
    const pinned = standingRecordSchema.safeParse(card.typeDetails.standingRecord).data;
    const withOrderedParameters = (record: z.infer<typeof standingRecordSchema>) => ({
      ...record,
      problem: {
        ...record.problem,
        parameters: record.problem.parameters.toSorted((left, right) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0
        ),
      },
    });
    same.push(['leanEligible', candidate.leanEligible !== false]);
    same.push([
      'standingRecord',
      !!pinned && isDeepStrictEqual(withOrderedParameters(candidate.standingRecord), withOrderedParameters(pinned)),
    ]);
  }
  return same
    .filter(([, equal]) => !equal)
    .map(([field]) => ({ path: `candidate.${field}`, rule: 'input_references' }));
}
/**
 * Server #67 H08: choosing a catalog entry that is not ready for a solve completes it into its next version. The
 * candidate repeats everything the entry establishes and fills only what it lacks, cites the entry's original
 * source as its own original source (at the entry's locator when one is recorded) and has retrieved it. These are
 * the server's completion checks (`catalogChoiceStands` and the retrieval binding), reported while the model can
 * correct its submission; the server alone also checks the stored limits and that no other target holds the
 * completed question.
 */
function completionIssues(
  value: Extract<z.infer<typeof taskOutputSchema>, { kind: 'target_resolution' }>,
  candidate: NonNullable<Extract<z.infer<typeof taskOutputSchema>, { kind: 'target_resolution' }>['candidate']>,
  card: CatalogTarget
): ValidationIssue[] {
  const details = card.typeDetails as Record<string, unknown>;
  const kept = (known: unknown, given: unknown) => known === null || known === undefined || known === given;
  const refs = Array.isArray(details.sourceRefs)
    ? (details.sourceRefs as { url?: unknown; role?: unknown; locator?: unknown }[])
    : [];
  const originals = refs.filter((ref) => ref.role === 'original' && typeof ref.url === 'string');
  const bound = candidate.sources
    .filter(
      (source) =>
        source.role === 'original' &&
        originals.some((ref) => ref.url === source.url && (ref.locator === null || ref.locator === source.locator))
    )
    .map((source) => source.url);
  const same: [string, boolean][] = [
    ['workType', candidate.workType === card.workType],
    ['statement', details.statementQuality !== 'exact' || candidate.statement === details.statementMarkdown],
    ['assumptions', kept(details.assumptionsMarkdown, candidate.assumptions)],
    ['resolutionCriteria', kept(details.resolutionCriteriaMarkdown, candidate.resolutionCriteria)],
    ['successStandard', kept(card.successStandard, candidate.successStandard)],
    ['scope', kept(card.scope, candidate.scope)],
    ['questionLocator', kept(card.questionLocator, candidate.questionLocator)],
    [
      'documentedStatus',
      card.documentedStatus.sources.length === 0 ||
        isDeepStrictEqual(
          {
            ...catalogStatus(candidate.documentedStatus),
            asOf: { ...candidate.documentedStatus.asOf, originalText: null },
          },
          { ...catalogStatus(card.documentedStatus), asOf: { ...card.documentedStatus.asOf, originalText: null } }
        ),
    ],
    ['sources', bound.length > 0],
  ];
  const issues = same
    .filter(([, equal]) => !equal)
    .map(([field]) => ({ path: `candidate.${field}`, rule: 'input_references' }));
  if (bound.length && !value.retrieval.sources.some((source) => bound.includes(source.url)))
    issues.push({ path: 'retrieval.sources', rule: 'input_references' });
  return issues;
}
/**
 * What the model returns for a role. `compact_solve` is a computing subscription solve: its files are named
 * by path and captured from the sandbox. `inline_solve` is a solve with no sandbox, so it names no files.
 */
export const modelRoles = [
  'scout',
  'quick_screen',
  'novelty',
  'novelty_check',
  'target_resolution',
  'solve_preparation',
  'compact_solve',
  'inline_solve',
  'critique',
  'verify_estimate',
  'verify_statement',
  'verify_review',
  'verify_backtranslate',
  'verify_backjudge',
  'formalize',
  'publish',
  'helper',
] as const;
export const modelRoleSchema = z.enum(modelRoles);
export type ModelRole = z.infer<typeof modelRoleSchema>;
/**
 * A prepared prompt is placed in the solve's input, which is encoded twice on its way to the adapter (text can
 * grow up to sevenfold) and must fit the 8 MiB request limit with everything else the solve is given.
 */
export const preparedPromptBytes = 512 * 1024;
// The limit is on the uploaded bytes, so a prompt over it is a correctable output, not a later refusal.
const preparedPromptText = z
  .string()
  .min(1)
  .max(preparedPromptBytes)
  .refine((value) => Buffer.byteLength(value) <= preparedPromptBytes, 'field_shape');
/** The preparation returns its prompt as text; the client uploads it and delivers the reference. Before go-v2.64. */
export const localPreparationBeforeKnownResultSchema = z.strictObject({
  kind: z.literal('solve_preparation'),
  targetVersionId: idSchema,
  preparedPrompt: preparedPromptText,
});
/**
 * Preparations of every revision. go-v2.64 (run 50) adds `knownResult`: a known result that settles the target. The
 * prompt may then be null, which is never uploaded; the task's `requirePreparedPrompt` (a run that goes on) still
 * asks for it, and an older plan's grammar has neither (`knownResultGrammar`).
 */
export const localPreparationSchema = z
  .strictObject({
    kind: z.literal('solve_preparation'),
    targetVersionId: idSchema,
    preparedPrompt: preparedPromptText.nullable(),
    knownResult: preparationKnownResultSchema.nullable().optional(),
  })
  .refine((v) => v.preparedPrompt !== null || v.knownResult != null, 'preparation_known_result');
export const helperOutput = z.strictObject({ lessons: z.array(helperLessonSchema).max(500) });
const localSchemas = {
  helper: helperOutput,
  solve_preparation: localPreparationSchema,
  inline_solve: compactSolveOutputSchema,
} as const;
type LocalRole = keyof typeof localSchemas;
const local = (role: ModelRole): role is LocalRole =>
  role === 'helper' || role === 'solve_preparation' || role === 'inline_solve';
export const modelSchema = (role: ModelRole): z.ZodType =>
  local(role) ? localSchemas[role] : outputSchemas[role as Exclude<ModelRole, LocalRole>];

export function modelRole(profile: Pick<ExecutionProfile, 'role' | 'model' | 'computation'>): ModelRole {
  if (profile.role !== 'solve') return profile.role;
  return profile.computation ? 'compact_solve' : 'inline_solve';
}
/** The delivery role whose rules a model-facing role follows. */
const rulesRole = (role: Exclude<ModelRole, 'helper'>) => (role === 'inline_solve' ? 'solve' : role);
type Json = Record<string, unknown>;
/**
 * The contract's vendor projection (`modelOutputGrammar`), for the two roles whose model-facing schema is
 * local: discriminated unions as anyOf, constants as one-value enums, and, on an API-key route, every bound
 * the provider's strict schema subset does not take moved into the node's description, where the model
 * still reads it. Full validation of the returned value stays authoritative. The projection of a role the
 * contract also projects is the contract's own, byte for byte (tested).
 */
export function projectGrammar(node: Json, provider: 'openai' | 'anthropic', mode: 'subscription' | 'api_key'): Json {
  const unsupported =
    mode === 'subscription'
      ? []
      : provider === 'anthropic'
        ? [
            'minLength',
            'maxLength',
            'minimum',
            'maximum',
            'exclusiveMinimum',
            'exclusiveMaximum',
            'multipleOf',
            'maxItems',
            'pattern',
          ]
        : ['minLength', 'maxLength'];
  const project = (value: Json): Json => {
    const result = { ...value };
    delete result.$schema;
    if (result.oneOf) {
      result.anyOf = result.oneOf;
      delete result.oneOf;
    }
    if ('const' in result) {
      result.enum = [result.const];
      delete result.const;
    }
    const removed: string[] = [];
    for (const key of Object.keys(result))
      if (
        unsupported.includes(key) ||
        (mode === 'api_key' && provider === 'anthropic' && key === 'minItems' && Number(result[key]) > 1)
      ) {
        removed.push(`${key}=${JSON.stringify(result[key])}`);
        delete result[key];
      }
    if (removed.length)
      result.description = `${typeof result.description === 'string' ? result.description + ' ' : ''}Required constraints: ${removed.join('; ')}.`;
    for (const key of ['properties', '$defs', 'definitions'])
      if (result[key])
        result[key] = Object.fromEntries(
          Object.entries(result[key] as Record<string, Json>).map(([name, child]) => [name, project(child)])
        );
    if (provider === 'openai' && result.properties && typeof result.properties === 'object')
      result.required = Object.keys(result.properties);
    if (result.items && typeof result.items === 'object' && !Array.isArray(result.items))
      result.items = project(result.items as Json);
    for (const key of ['anyOf', 'allOf'])
      if (Array.isArray(result[key])) result[key] = (result[key] as Json[]).map(project);
    return result;
  };
  return project(node);
}
/** The Anthropic strict-schema limit on parameters with union types in one request. */
export const anthropicUnionLimit = 16;
/** How many nodes of a schema are unions (an `anyOf` or a list of types), as Anthropic counts them. */
export function unionCount(node: unknown): number {
  if (!node || typeof node !== 'object') return 0;
  const own = !Array.isArray(node) && ((node as Json).anyOf || Array.isArray((node as Json).type)) ? 1 : 0;
  return own + Object.values(node).reduce((sum: number, child) => sum + unionCount(child), 0);
}
/**
 * Candidate variants share fields in the Anthropic API-key grammar. Local validation still checks the
 * discriminated schema and its work-type-specific requirements, including retained two-type plans.
 */
function sharedCandidateFields(schema: Json): Json {
  if (!Array.isArray(schema.anyOf)) return schema;
  const variants = schema.anyOf as { properties?: Record<string, Json> }[];
  const props = (workType: string) =>
    variants.find((variant) => isDeepStrictEqual(variant.properties?.workType?.enum, [workType]));
  const open = props('open_problem');
  const refutation = props(refuteClaimWorkType);
  const record = props(breakRecordWorkType)?.properties;
  if (variants.length !== (record ? 3 : 2)) return schema;
  const authors = open?.properties?.authors;
  const status = open?.properties?.documentedStatus;
  const statusFields = status?.properties as Record<string, Json> | undefined;
  const sourceVersion = refutation?.properties?.sourceVersion;
  if (!open?.properties || !sourceVersion || !authors || !status || !statusFields?.status) return schema;
  const { anyOf: _variants, ...annotations } = schema;
  return {
    ...open,
    ...annotations,
    properties: {
      ...open.properties,
      workType: {
        ...open.properties.workType,
        enum: ['open_problem', refuteClaimWorkType, ...(record ? [breakRecordWorkType] : [])],
      },
      authors: {
        ...authors,
        description:
          `${authors.description ?? ''} For refute_claim, include at least one author.${record ? ' For break_record, include the incumbent holders.' : ''}`.trim(),
      },
      documentedStatus: {
        ...status,
        properties: {
          ...statusFields,
          status: {
            ...statusFields.status,
            description:
              `${statusFields.status.description ?? ''} For refute_claim, set the status to asserted.${record ? ' For break_record, set it to standing.' : ''}`.trim(),
          },
        },
      },
      sourceVersion: {
        ...sourceVersion,
        description: `${sourceVersion.description ?? ''} Required for refute_claim. Omit for other work types.`.trim(),
      },
      ...(record
        ? {
            standingRecord: {
              ...record.standingRecord,
              description:
                `${record.standingRecord?.description ?? ''} Required for break_record. Omit for other work types.`.trim(),
            },
            leanEligible: {
              ...record.leanEligible,
              description:
                'Only for break_record. Give true for a credible complete Lean route, false if unsuitable, or omit when unknown.',
            },
            leanPlan: {
              ...record.leanPlan,
              description: 'Required when break_record has leanEligible true. Omit otherwise.',
            },
          }
        : {}),
    },
  };
}
/**
 * go-v2.2 (#67 H05) at the provider boundary: the grammar a provider is sent. The contract's grammar marks each field
 * go-v2.2 adds with its default; strict provider schemas take no `default` keyword, so it is removed (the field stays
 * required). On an Anthropic API-key route, finite nullable fields use enums and candidate kinds share common fields.
 * A `sourceId` with a contract default can become an optional string. The required record source ID remains nullable.
 */
export function providerGrammar(
  schema: Json,
  provider: 'openai' | 'anthropic',
  mode: 'subscription' | 'api_key',
  /** The role and the exact catalog options already bound to a resolver task. */
  role?: string,
  offeredTargetIds?: readonly string[],
  inventoryMenu = false
): Json {
  // `optional`: a nullable property becomes its non-null form and is no longer required; `nulls`: a property the
  // role must give as null becomes `null` alone; `drop`: left out.
  const anthropicApi = provider === 'anthropic' && mode === 'api_key';
  // A pinned inventory task cannot return search candidates, and a search task cannot annotate
  // inventory entries. Project the applicable branch to fit the Anthropic API union limit.
  if (anthropicApi && role === 'scout') {
    const properties = schema.properties as Record<string, Json> | undefined;
    const outcome = properties?.outcome;
    const variants = outcome?.anyOf as Json[] | undefined;
    if (variants?.some((v) => 'menuNotes' in ((v.properties ?? {}) as Json))) {
      const allowed = variants.flatMap((variant) => {
        const fields = variant.properties as Record<string, Json>;
        if (inventoryMenu) return fields.candidates ? [] : [variant];
        if (fields.picks) return [];
        const { menuNotes: _notes, verdicts: _verdicts, rankingSummary: _ranking, ...search } = fields;
        // Search no_target has no inventory parts to assess. The contract accepts the omitted empty triage.
        return [
          {
            ...variant,
            properties: search,
            required: (variant.required as string[]).filter((name) => Object.hasOwn(search, name)),
          },
        ];
      });
      schema = { ...schema, properties: { ...properties, outcome: { ...outcome, anyOf: allowed } } };
    }
  }
  let nulls: ReadonlySet<string> = new Set();
  const strip = (node: unknown, optional: ReadonlySet<string>, drop: ReadonlySet<string>): unknown => {
    if (Array.isArray(node)) return node.map((child) => strip(child, optional, drop));
    if (!node || typeof node !== 'object') return node;
    const result: Json = {};
    const entry = anthropicApi ? sharedCandidateFields(node as Json) : (node as Json);
    const properties = entry.properties as Record<string, Json> | undefined;
    const required = Array.isArray(entry.required) ? entry.required : [];
    const optionalHere = (name: string) =>
      optional.has(name) && (name === 'sourceId' ? properties?.[name]?.default === null : !required.includes(name));
    for (const [key, value] of Object.entries(entry)) {
      if (key === 'default') continue;
      if ((key === 'properties' || key === '$defs' || key === 'definitions') && value && typeof value === 'object') {
        result[key] = Object.fromEntries(
          Object.entries(value as Json)
            .filter(([name]) => key !== 'properties' || !drop.has(name))
            .map(([name, child]) => {
              const projected = strip(child, optional, drop) as Json;
              if (key !== 'properties') return [name, projected];
              if (anthropicApi && name === 'leanEligible' && isDeepStrictEqual(projected.type, ['boolean', 'null'])) {
                const { type: _type, ...annotations } = projected;
                return [name, { ...annotations, enum: [true, false, null] }];
              }
              if (!Array.isArray(projected.anyOf)) return [name, projected];
              const { anyOf: branches, ...annotations } = projected;
              if (anthropicApi && role === 'target_resolution' && name === 'catalogChoice' && offeredTargetIds)
                return [name, { ...annotations, enum: [...offeredTargetIds, null] }];
              if (nulls.has(name) && (branches as Json[]).some((branch) => branch.type === 'null'))
                return [name, { ...annotations, type: 'null' }];
              if (
                anthropicApi &&
                name === 'difficulty' &&
                branches.length === 2 &&
                branches.some((branch: Json) => branch.type === 'integer') &&
                branches.some((branch: Json) => branch.type === 'null')
              )
                return [name, { ...annotations, enum: [1, 2, 3, 4, 5, null] }];
              if (!optionalHere(name)) return [name, projected];
              const [kept, ...rest] = (branches as Json[]).filter((branch) => branch.type !== 'null');
              if (!kept || rest.length) return [name, projected];
              // No longer nullable here: the field is left out when unknown, which the description must say.
              const stated =
                typeof annotations.description === 'string'
                  ? annotations.description.replace(/,? else null\.$/u, '; leave it out when unknown.')
                  : annotations.description;
              const description = [stated, kept.description].filter(Boolean).join(' ');
              return [name, { ...annotations, ...kept, ...(description ? { description } : {}) }];
            })
        );
        continue;
      }
      if (key === 'required' && Array.isArray(value)) {
        result[key] = value.filter((name) => !drop.has(String(name)) && !optionalHere(String(name)));
        continue;
      }
      result[key] = strip(value, optional, drop);
    }
    return result;
  };
  const none = new Set<string>();
  let projected = strip(schema, none, none) as Json;
  if (anthropicApi)
    for (const [optional, narrowed, drop] of [
      [['sourceId'], [], []],
      [['sourceId', 'leanPlan'], [], []],
      // A resolver's candidate gives no difficulty and no selection rating (`resolver_no_rating`).
      [['sourceId', 'leanPlan'], role === 'target_resolution' ? ['difficulty', 'selectionRating'] : [], []],
      [
        ['sourceId', 'leanPlan'],
        role === 'target_resolution' ? ['difficulty', 'selectionRating'] : [],
        ['relatedTargets'],
      ],
    ] as const) {
      if (unionCount(projected) <= anthropicUnionLimit) break;
      nulls = new Set(narrowed);
      projected = strip(schema, new Set(optional), new Set(drop)) as Json;
    }
  return projected;
}
/**
 * The grammar and its acknowledged rules for a model-facing role. Roles the contract projects are taken from
 * it; the two local roles (a preparation, a solve with no sandbox) are projected here in the same way.
 */
export function modelGrammar(
  role: ModelRole,
  provider: 'openai' | 'anthropic',
  mode: 'subscription' | 'api_key',
  revision: z.infer<typeof storedContractRevisionSchema> = researchContractRevision
): { name: string; schema: Json; instructions: string } {
  if (!local(role)) {
    const { name, schema, instructions } = modelOutputGrammar(role, provider, mode, revision);
    return { name, schema, instructions };
  }
  // go-v2.29 (N1): an inline solve's grammar requires the headline, as the contract's solve grammars do; an older
  // revision keeps exactly its own grammar and rules. go-v2.66: it also asks for the optional helper lesson report.
  const grammar =
    role === 'inline_solve'
      ? supportsHelperLessons(revision)
        ? compactSolveLessonsGrammarSchema
        : supportsResultHeadline(revision)
          ? compactSolveHeadlineGrammarSchema
          : compactSolveBeforeHeadlineSchema
      : role === 'solve_preparation' && !supportsKnownResult(revision)
        ? localPreparationBeforeKnownResultSchema
        : localSchemas[role];
  return {
    name: `coldharvest_${role}_v2`,
    schema: projectGrammar(
      JSON.parse(JSON.stringify(z.toJSONSchema(grammar, { target: 'draft-7', unrepresentable: 'throw' }))) as Json,
      provider,
      supportsNativeApiKeys(revision) ? 'subscription' : mode
    ),
    instructions:
      role === 'helper'
        ? 'Return exactly one JSON object with a lessons array.'
        : outputInstructions(rulesRole(role), revision) +
          (supportsDifficulty(revision) ? '\n\n' + difficultyAnchors : ''),
  };
}

export type Normalization =
  /** A value that arrived as a string containing JSON was parsed. `path` is its schema path. */
  | { kind: 'json_string'; path: string }
  /** A compact envelope with no `files` got an empty list, because the role produced no files. */
  | { kind: 'missing_files' }
  /** Source URLs were rewritten to their exact WHATWG serialization, as the contract requires. */
  | { kind: 'source_urls'; count: number };
const record = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const structured = (value: unknown) => record(value) || Array.isArray(value);
/** Keys of the schema and array indexes only; a model-supplied key never enters a path. */
const pathText = (path: readonly PropertyKey[]) =>
  path
    .map((part) => (typeof part === 'number' ? String(part) : String(part).replace(/[^A-Za-z0-9_-]/g, '_')))
    .join('.')
    .slice(0, 300) || '(root)';
function parsedJson(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return structured(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
function at(root: unknown, path: readonly PropertyKey[]): unknown {
  let value = root;
  for (const part of path) {
    if (!structured(value)) return undefined;
    value = (value as Record<PropertyKey, unknown>)[part];
  }
  return value;
}
function replaced(root: unknown, path: readonly PropertyKey[], value: unknown): unknown {
  if (!path.length) return value;
  const [head, ...rest] = path;
  const copy = (Array.isArray(root) ? [...root] : { ...(root as Json) }) as Record<PropertyKey, unknown>;
  copy[head!] = replaced(copy[head!], rest, value);
  return copy;
}
/** Every issue with its absolute path, including the branches of a failed union. */
function flat(issues: readonly z.core.$ZodIssue[], base: readonly PropertyKey[] = [], depth = 0): z.core.$ZodIssue[] {
  return issues.flatMap((issue) => {
    const path = [...base, ...issue.path];
    const own = { ...issue, path } as z.core.$ZodIssue;
    return issue.code === 'invalid_union' && depth < 6
      ? [own, ...issue.errors.flatMap((branch) => flat(branch, path, depth + 1))]
      : [own];
  });
}
/** The most JSON strings one output is parsed at; the receipt schema admits as many records. */
export const normalizationBound = 4096;
const sourceBearing = ['sources', 'materialLeads'];
function normalizeUrls(value: unknown, count: { n: number }, depth = 0): unknown {
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((item) => normalizeUrls(item, count, depth + 1));
  if (!record(value)) return value;
  const result: Json = {};
  for (const [key, item] of Object.entries(value)) {
    const source = (entry: unknown): unknown => {
      if (!record(entry) || typeof entry.url !== 'string') return entry;
      try {
        if (!entry.url.isWellFormed()) return entry;
        const href = new URL(entry.url).href;
        if (href === entry.url || !httpUrlSchema.safeParse(href).success) return entry;
        count.n++;
        return { ...entry, url: href };
      } catch {
        return entry;
      }
    };
    // go-v2.64 (run 50): a known result's reformulation cites its bridging facts' sources as well.
    const lead = (entry: Json): Json => {
      const reformulation = entry.reformulation;
      return {
        ...entry,
        source: source(entry.source),
        ...(record(reformulation) &&
          Array.isArray(reformulation.bridges) && {
            reformulation: {
              ...reformulation,
              bridges: reformulation.bridges.map((bridge) =>
                record(bridge) ? { ...bridge, source: source(bridge.source) } : bridge
              ),
            },
          }),
      };
    };
    result[key] =
      sourceBearing.includes(key) && Array.isArray(item)
        ? item.map((entry) => (key === 'materialLeads' && record(entry) ? lead(entry) : source(entry)))
        : key === 'source' || key === 'strongerSource'
          ? source(item)
          : normalizeUrls(item, count, depth + 1);
  }
  return result;
}
/**
 * R1a. Two repairs, each recorded: a JSON string where the schema wants an object or a list is parsed, and a
 * compact envelope with no `files` gets an empty list when nothing was produced. Source URLs additionally
 * take their exact WHATWG serialization, the canonical form the contract validates and digests. Nothing
 * else is coerced, and a string the schema accepts as text is never parsed.
 */
export function normalizeOutput(
  role: ModelRole,
  returned: unknown,
  producedFiles: number | null = null
): { value: unknown; applied: Normalization[] } {
  const schema = modelSchema(role),
    applied: Normalization[] = [];
  let value = returned;
  const root = parsedJson(value);
  if (root !== undefined) {
    value = root;
    applied.push({ kind: 'json_string', path: '(root)' });
  }
  // Every eligible value is parsed; the bound only guards against a value that never settles. An output
  // has far fewer object and list positions than this.
  for (let round = 0; round < normalizationBound; round++) {
    const result = schema.safeParse(value);
    if (result.success) break;
    const target = flat(result.error.issues).find(
      (issue) =>
        issue.path.length > 0 &&
        ((issue.code === 'invalid_type' && ['object', 'array', 'record', 'tuple'].includes(issue.expected)) ||
          issue.code === 'invalid_union') &&
        parsedJson(at(value, issue.path)) !== undefined
    );
    if (!target) break;
    value = replaced(value, target.path, parsedJson(at(value, target.path)));
    applied.push({ kind: 'json_string', path: pathText(target.path) });
  }
  // R1a names this repair for any envelope that carries `files`. The go-v2.1 compact envelope requires at
  // least one file, so here the repaired value is still refused, now with the rule that says why
  // (`files: too_small`) instead of a missing field.
  if (role === 'compact_solve' && record(value) && !('files' in value) && producedFiles === 0) {
    value = { ...value, files: [] };
    applied.push({ kind: 'missing_files' });
  }
  const count = { n: 0 };
  const urls = normalizeUrls(value, count);
  if (count.n) {
    value = urls;
    applied.push({ kind: 'source_urls', count: count.n });
  }
  return { value, applied };
}

const issueLimit = 64;
function localIssues(role: LocalRole, value: unknown): ValidationIssue[] {
  const result = localSchemas[role].safeParse(value);
  if (result.success) {
    if (role !== 'inline_solve' || !('kind' in result.data) || result.data.kind !== 'solve') return [];
    if (Buffer.byteLength(JSON.stringify(result.data)) > transportLimits.jsonBytes)
      return [{ path: '(root)', rule: 'output_bytes' }];
    // Report nonexistent file references while the inline solve can still correct its output.
    const recordIssue = result.data.standingRecordResult?.evidencePaths.length
      ? [{ path: 'standingRecordResult.evidencePaths', rule: 'reference_binding' }]
      : [];
    return [
      ...recordIssue,
      ...result.data.findings.flatMap((finding, at) =>
        finding.evidencePaths.length ? [{ path: `findings.${at}.evidencePaths`, rule: 'reference_binding' }] : []
      ),
    ].slice(0, issueLimit);
  }
  const seen = new Set<string>(),
    issues: ValidationIssue[] = [];
  for (const issue of result.error.issues) {
    const path = pathText(issue.path);
    const rule = namedOutputCheckSchema.safeParse(issue.message).success
      ? issue.message
      : /^[a-z0-9_]{1,100}$/.test(issue.code ?? '')
        ? issue.code!
        : 'field_shape';
    if (seen.has(`${path}\0${rule}`) || issues.length >= issueLimit) continue;
    seen.add(`${path}\0${rule}`);
    issues.push(validationIssueSchema.parse({ path, rule }));
  }
  return issues;
}
/**
 * Schema issues of a model-facing value, then its bindings to the task's frozen input. The compact and
 * inline solve are bound when their files are captured; a preparation only has to name its target version.
 */
export function outputIssues(
  role: ModelRole,
  value: unknown,
  context: OutputContext,
  catalogTargets?: readonly CatalogTarget[],
  namedTargets?: readonly number[]
): ValidationIssue[] {
  // go-v2.29 (N1): a solve whose task requires a headline is told so while the model can still add it.
  const headlineMissing = (solve: unknown) =>
    context.requireHeadline === true &&
    revisionOutputChecks(solve as { kind: string; headline?: string }, true).length > 0;
  // go-v2.66 (the helper A/B test): a lesson report names only the helpers the solve was given, and only lines within
  // each note, as the contract's submission check names it.
  const lessonIssues = (solve: unknown, at: string): ValidationIssue[] => {
    const lines = context.helperNoteLines;
    const report = (solve as { helperLessons?: readonly HelperLesson[] | null }).helperLessons;
    if (!report) return [];
    // An older plan's solve was never asked for one (the service refuses it).
    if (!lines) return [{ path: at + 'helperLessons', rule: 'helper_lessons' }];
    const index = report.findIndex(({ helperId, used, rejected }) => {
      const count = Object.hasOwn(lines, helperId) ? lines[helperId] : undefined;
      return count === undefined || [...used, ...rejected.map(({ lesson }) => lesson)].some((line) => line > count);
    });
    return index < 0 ? [] : [{ path: at + 'helperLessons.' + index, rule: 'helper_lessons' }];
  };
  if (local(role)) {
    const issues = localIssues(role, value);
    if (issues.length || role === 'helper') return issues;
    if (role === 'inline_solve' && headlineMissing(value)) return [{ path: 'headline', rule: 'solve_headline' }];
    if (role === 'inline_solve') {
      const lessons = lessonIssues(value, '');
      if (lessons.length) return lessons;
    }
    // go-v2.64: a preparation whose run goes on after a known result still writes its prompt, as the contract's
    // submission check names it.
    if (
      role === 'solve_preparation' &&
      context.requirePreparedPrompt === true &&
      (value as { preparedPrompt: unknown }).preparedPrompt === null
    )
      return [{ path: 'preparedPrompt', rule: 'preparation_known_result' }];
    return (value as { targetVersionId: string }).targetVersionId === context.targetVersionId
      ? []
      : [{ path: 'targetVersionId', rule: 'input_references' }];
  }
  const schema = outputValidationIssues(role, value);
  // go-v2.42 (VF): a statement review without its fidelity review is named while the reviewer can still add it;
  // go-v2.52: so is one without its catalog-claim assessment.
  if (
    !schema.length &&
    role === 'verify_review' &&
    (context.requireFidelity === true || context.requireCatalogClaim === true)
  ) {
    // Each flag is checked as the contract's submission check does, on its own.
    const [missing] = revisionOutputChecks(
      value as { kind: string; targetVerdict?: unknown },
      false,
      context.requireFidelity === true,
      context.requireCatalogClaim === true
    );
    if (missing === 'verify_catalog_claim') return [{ path: 'catalogClaim', rule: 'verify_catalog_claim' }];
    if (missing) return [{ path: 'targetVerdict', rule: 'verify_fidelity' }];
  }
  if (
    schema.length ||
    role === 'verify_estimate' ||
    role === 'verify_statement' ||
    role === 'verify_review' ||
    role === 'verify_backtranslate' ||
    role === 'verify_backjudge' ||
    role === 'formalize' ||
    role === 'publish'
  )
    return schema;
  if (role === 'novelty_check') {
    const supplied = new Set(context.artifactIds.map((id) => '/v2/artifacts/' + id));
    const report = value as PostSolveNoveltyOutput;
    const findings =
      report.findings?.flatMap(({ findingId }, index) =>
        context.findingIds.includes(findingId)
          ? []
          : [{ path: 'findings.' + index + '.findingId', rule: 'reference_binding' as const }]
      ) ?? [];
    return [
      ...findings,
      // go-v2.80: a report judges exactly the papers a person supplied for the check, or the service refuses it.
      ...(judgesSuppliedPapers(context.suppliedPapers ?? [], report)
        ? []
        : [{ path: 'suppliedPapers', rule: 'supplied_papers' as const }]),
      ...report.lean.flatMap(({ url }, index) =>
        url.startsWith('/v2/artifacts/') && !supplied.has(url)
          ? [{ path: 'lean.' + index + '.url', rule: 'reference_binding' as const }]
          : []
      ),
    ].slice(0, 64);
  }
  if (role === 'compact_solve') {
    const result = (value as { result: { targetVersionId: string } }).result;
    if (headlineMissing(result)) return [{ path: 'result.headline', rule: 'solve_headline' }];
    const lessons = lessonIssues(result, 'result.');
    if (lessons.length) return lessons;
    return result.targetVersionId === context.targetVersionId
      ? []
      : [{ path: 'result.targetVersionId', rule: 'input_references' }];
  }
  // Delivery semantics, not the stricter submission feedback: a ranked scout with one candidate outside the
  // selected fields is delivered, and the service skips that candidate while keeping the others (R5).
  const parsed = taskOutputSchema.safeParse(value);
  if (parsed.success && checkOutputReferences(parsed.data, context))
    return catalogTargets === undefined ? [] : catalogIssues(parsed.data, catalogTargets, namedTargets);
  const named = outputBindingIssues(role, value, context);
  return named.length ? named : [{ path: '(root)', rule: 'input_references' }];
}
/**
 * The rule a re-screen's output is refused under when it drops or changes a material lead of the screen it
 * continues. The service checks the same on delivery (and answers only that the output is invalid): named
 * here, the model is told which part to correct while it still can.
 */
export const rescreenLeadsRule = 'rescreen_prior_leads_kept';
/**
 * go-v2.2 (#67 H05): the rule an output is refused under when it reports a `blocked_everywhere` lead the service
 * would refuse: one not blocked for every provider of the role, as the task's `sourceAccess` lists them. Named here,
 * the model is told while it can still keep the lead unresolved instead.
 */
export const blockedEverywhereRule = 'blocked_everywhere_listed';
/**
 * The rule a research output is sent back under, in its session, when its text holds a control character (#179,
 * CH-55532). A model that writes a LaTeX command with one backslash in its tool call's JSON gets it decoded:
 * `\frac` → form feed, `\beta` → backspace, `\rho` → carriage return. Line feeds and tabs are text and are never named.
 * Submission feedback only: delivery accepts what it always accepted.
 */
export const controlCharacterRule = 'text_control_character';
const controlCharacter = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\r(?!\n)/u;
/** The research roles whose text the rule reads. Not publish, which has its own rules, and not Lean or helper output. */
const controlCheckedRoles: ReadonlySet<ModelRole> = new Set([
  'compact_solve',
  'inline_solve',
  'critique',
  'novelty',
  'novelty_check',
  'verify_review',
]);
/** Each string of a research role's output that holds a control character, by path (at most eight). */
export function controlCharacterIssues(role: ModelRole, value: unknown): ValidationIssue[] {
  return controlCheckedRoles.has(role) ? controlCharacterPaths(value) : [];
}
/** Whether any string of a value holds a control character the rule names, whatever the role. */
export const holdsControlCharacter = (value: unknown) => controlCharacterPaths(value).length > 0;
function controlCharacterPaths(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const visit = (node: unknown, parts: readonly (string | number)[]) => {
    if (issues.length >= 8) return;
    if (typeof node === 'string') {
      if (!controlCharacter.test(node)) return;
      const path = parts.length ? parts.join('.') : '(root)';
      const issue = validationIssueSchema.safeParse({ path, rule: controlCharacterRule });
      issues.push(issue.success ? issue.data : { path: '(root)', rule: controlCharacterRule });
    } else if (Array.isArray(node)) node.forEach((item, index) => visit(item, [...parts, index]));
    else if (node !== null && typeof node === 'object')
      for (const [key, item] of Object.entries(node)) visit(item, [...parts, key]);
  };
  visit(value, []);
  return issues;
}
function excludesOnlyBlocked(
  value: unknown,
  exclusions?: { blockedForEveryone: readonly string[]; blockedForOthers: readonly string[]; aloneInRole: boolean }
): boolean {
  const leads =
    (value as { retrieval?: { materialLeads?: { disposition: string; source: { url: string } }[] } }).retrieval
      ?.materialLeads ?? [];
  const excluded = leads.filter((lead) => lead.disposition === 'blocked_everywhere');
  if (!excluded.length) return true;
  if (!exclusions) return false;
  if (exclusions.aloneInRole) return true;
  const listed = new Set([...exclusions.blockedForEveryone, ...exclusions.blockedForOthers].map(canonicalSourceKey));
  return excluded.every((lead) => {
    try {
      return listed.has(canonicalSourceKey(sourceKey(lead.source.url)));
    } catch {
      return false;
    }
  });
}
/**
 * Whether a valid screen output keeps every prior lead: the same id and role, naming the same source (go-v2.2,
 * #67 H05: by its stated DOI or arXiv ID, or its address), as the service checks.
 */
function keepsPriorLeads(
  value: unknown,
  prior: readonly { id: string; url: string; role: string; sourceId?: string | null | undefined }[]
): boolean {
  const leads =
    (
      value as {
        retrieval?: {
          materialLeads?: { id: string; source: { url: string; role: string; sourceId?: string | null } }[];
        };
      }
    ).retrieval?.materialLeads ?? [];
  return prior.every((kept) =>
    leads.some(
      (lead) =>
        lead.id === kept.id &&
        lead.source.role === kept.role &&
        leadSourceMatches(lead.source, { url: kept.url, sourceId: kept.sourceId ?? null })
    )
  );
}
/** The contract's named check for a correction input: the first failed rule the contract names, else the shape. */
export function failedCheck(issues: readonly ValidationIssue[]): z.infer<typeof namedOutputCheckSchema> {
  for (const issue of issues) {
    const named = namedOutputCheckSchema.safeParse(issue.rule);
    if (named.success) return named.data;
  }
  return issues.some(
    (issue) =>
      issue.rule === 'input_references' ||
      issue.rule === 'selected_fields' ||
      issue.rule === rescreenLeadsRule ||
      issue.rule === blockedEverywhereRule
  )
    ? 'reference_binding'
    : 'field_shape';
}
/** One operator line per issue: the schema path and the rule name. */
export const issueText = (issues: readonly ValidationIssue[]) =>
  issues.map((issue) => `${issue.path}: ${issue.rule}`).join('; ');
export type ReadOutput =
  | { valid: true; value: unknown; applied: Normalization[] }
  | { valid: false; issues: ValidationIssue[]; applied: Normalization[] };
/**
 * go-v2.64: whether the grammar this task was given has known results (a screen's lead `reformulation`, a
 * preparation's `knownResult`). An older plan's has neither, and the service refuses either field from one.
 */
function knownResultGrammar(role: ModelRole, grammar: Json): boolean {
  const properties = (node: unknown) => (record(node) && record(node.properties) ? node.properties : {});
  if (role === 'solve_preparation') return Object.hasOwn(properties(grammar), 'knownResult');
  const lead = (properties(properties(grammar).retrieval).materialLeads as Json | undefined)?.items;
  return Object.hasOwn(properties(lead), 'reformulation');
}
/** The fields an older plan's grammar does not have, where a value gives them anyway (any value, null included). */
function knownResultFields(role: ModelRole, value: unknown): string[] {
  if (!record(value)) return [];
  if (role === 'solve_preparation')
    return [
      ...('knownResult' in value ? ['knownResult'] : []),
      ...(value.preparedPrompt === null ? ['preparedPrompt'] : []),
    ];
  const leads =
    record(value.retrieval) && Array.isArray(value.retrieval.materialLeads) ? value.retrieval.materialLeads : [];
  return leads.flatMap((lead, i) =>
    record(lead) && ('reformulation' in lead || lead.disposition === 'known_result')
      ? [`retrieval.materialLeads.${i}.${'reformulation' in lead ? 'reformulation' : 'disposition'}`]
      : []
  );
}
function permitsScoutMenuNotes(grammar: Json): boolean {
  const outcome = (grammar.properties as Record<string, Json> | undefined)?.outcome;
  return (
    Array.isArray(outcome?.anyOf) &&
    outcome.anyOf.some((v: Json) => v.properties && Object.hasOwn(v.properties as object, 'menuNotes'))
  );
}

/** Normalize, then validate in full. */
export function readOutput(
  role: ModelRole,
  returned: unknown,
  context: OutputContext,
  producedFiles: number | null = null,
  /** A re-screen's prior leads (`LaunchBlock.priorLeads`); absent for every other task. */
  priorLeads?: readonly { id: string; url: string; role: string; sourceId?: string | null | undefined }[],
  catalogTargets?: readonly CatalogTarget[],
  /** go-v2.2: which sources this task may report as blocked for every provider (`LaunchBlock.exclusions`). */
  exclusions?: {
    blockedForEveryone: readonly string[];
    blockedForOthers: readonly string[];
    aloneInRole: boolean;
  },
  /** Server #67 H06: the offered targets the participant named by number (`LaunchBlock.namedTargets`). */
  namedTargets?: readonly number[],
  grammar?: Json
): ReadOutput {
  const { value, applied } = normalizeOutput(role, returned, producedFiles);
  const issues = outputIssues(role, value, context, catalogTargets, namedTargets);
  if (issues.length) return { valid: false, issues, applied };
  if (
    role === 'scout' &&
    grammar &&
    record(value) &&
    record(value.outcome) &&
    'menuNotes' in value.outcome &&
    !permitsScoutMenuNotes(grammar)
  )
    return { valid: false, issues: [{ path: 'outcome.menuNotes', rule: 'scout_menu_notes' }], applied };
  // go-v2.64: a known result under an older plan's grammar, which the service would refuse.
  const unknownFields =
    (role === 'novelty' || role === 'solve_preparation') && grammar && !knownResultGrammar(role, grammar)
      ? knownResultFields(role, value)
      : [];
  if (unknownFields.length)
    return {
      valid: false,
      issues: unknownFields.slice(0, issueLimit).map((path) => ({ path, rule: 'field_shape' })),
      applied,
    };
  if (!excludesOnlyBlocked(value, exclusions))
    return { valid: false, issues: [{ path: 'retrieval.materialLeads', rule: blockedEverywhereRule }], applied };
  if (role === 'novelty' && priorLeads?.length && !keepsPriorLeads(value, priorLeads))
    return { valid: false, issues: [{ path: 'retrieval.materialLeads', rule: rescreenLeadsRule }], applied };
  // Parsed data, so unknown keys cannot ride along; strict schemas already refused them.
  return { valid: true, value: modelSchema(role).parse(value), applied };
}
