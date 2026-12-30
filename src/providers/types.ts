import type { MemoryScopeFailure } from './memory-scope.ts';
import type { RuntimeCapabilities } from '@coldharvest/contracts/go-v1';
import type { LiveProgress } from './live-progress.ts';
// Provider execution is independent of the terminal and service transport. Full submitted inputs
// and raw native streams are private evidence; only parsed returned research is a public derivative.
import { z } from 'zod';
import {
  taskSchema,
  idSchema,
  modelPlanSchema,
  safeRelativePathSchema,
  scoutOutputSchema,
  quickScreenOutputSchema,
  noveltyOutputSchema,
  preparationOutputSchema,
  solveOutputSchema,
  critiqueOutputSchema,
  targetResolutionOutputSchema,
  transportPathKey,
  canonicalTransportJson,
  httpUrlSchema,
  type ProfileObservation,
  type ExecutionProfile,
  compactSolveSchema,
  materialNoveltyLeadGrammarSchema,
  outputRuleText,
  executionLimitsSchema,
  policyRefSchema,
  keySchema,
  thinkingControlSchema,
  taskRoleSchema,
  sha256Schema,
} from '@coldharvest/contracts/go-v1';
import {
  launchComputationCapabilitySchema,
  outputContextSchema,
  ratingSchema,
  scoutRetrievalCeiling,
  validationIssueSchema,
  withoutRevisionDefaults,
} from '@coldharvest/contracts/go-v2';
import {
  modelRoleSchema,
  catalogTargetsSchema,
  normalizationBound,
  readOutput,
  issueText,
  type Normalization,
  type ValidationIssue,
} from '../launch/output.ts';
import type { ReportedUsage } from './profile-budget.ts';
import { compactProfile, reliableProfile, settledFailureProfile } from './profile-format.ts';

export const providerLimits = Object.freeze({
  inputBytes: 8 * 1024 * 1024,
  // Codex embeds JSON research as a JSON string, which can double its encoded size.
  lineBytes: 33 * 1024 * 1024,
  streamBytes: 64 * 1024 * 1024,
  returnedBytes: 16 * 1024 * 1024,
  files: 128,
  toolCalls: 100,
  timeoutMs: 90 * 60 * 1000,
  probeMs: 15000,
});
/**
 * go-v2 (launch) tasks run on these adapters through one seam. The engine profile is the go-v2 profile in
 * the adapters' own execution-profile-v7 form: the same model, deadline, counts and computation capability,
 * without the go-v1 route rules, which do not bind a launch policy. `launch` carries what go-v2 changes:
 * the grammar the model receives, the corrections it may spend, and what its output must bind to.
 */
export const engineProfileSchema = z.strictObject({
  format: z.literal('execution-profile-v7'),
  revision: keySchema,
  role: taskRoleSchema,
  modelPolicy: policyRefSchema,
  promptPolicy: policyRefSchema,
  model: modelPlanSchema,
  thinking: thinkingControlSchema,
  limits: executionLimitsSchema,
  computation: launchComputationCapabilitySchema.nullable(),
});
/** One material lead of an earlier screen, as a re-screen must keep it. */
export const priorLeadSchema = z.strictObject({
  id: z.string().min(1).max(200),
  url: z.string().min(1).max(4096),
  role: z.string().min(1).max(200),
  // go-v2.2 (#67 H05): the work's stated identifier, so a re-screen may keep the lead at another copy's address.
  // Optional: a request journaled before go-v2.2 has none.
  sourceId: z.string().min(1).max(200).nullable().optional(),
});
export type PriorLead = z.infer<typeof priorLeadSchema>;
/**
 * go-v2.2 (#67 H05): which sources this task may report as `blocked_everywhere`, as the service told it in
 * `sourceAccess`: those blocked for every provider of its role, those blocked for every other one (a refusal in this
 * task completes them), and whether it runs the role alone (any refusal in this task is one).
 */
export const exclusionsSchema = z.strictObject({
  blockedForEveryone: z.array(z.string().min(1).max(4096)),
  blockedForOthers: z.array(z.string().min(1).max(4096)),
  aloneInRole: z.boolean(),
});
export type Exclusions = z.infer<typeof exclusionsSchema>;
export const launchBlockSchema = z.strictObject({
  /** Digest of the go-v2 profile the service pinned; receipts and deliveries name it. */
  profileSha256: sha256Schema,
  outputRole: modelRoleSchema,
  grammar: z.record(z.string(), z.unknown()),
  /** `turns.repairs`: corrections to an invalid output this execution may spend (R1c). */
  repairs: z.number().int().min(0).max(3),
  /** `limits.requests`, observed on a subscription route. */
  requests: z.number().int().min(1),
  context: outputContextSchema,
  /** A fresh resolver's acknowledged catalog cards. Absent on older saved requests; never defaulted. */
  catalogTargets: catalogTargetsSchema.optional(),
  /**
   * Server #67 H06: the catalog target numbers the participant's text names, for a resolver given the rule that a
   * new target names each offered one. Absent otherwise (and on older saved requests); never defaulted.
   */
  namedTargets: z.array(z.number().int().positive()).max(64).optional(),
  /**
   * Present on a re-screen only: the material leads of the screen it continues, by id and source. The
   * service refuses a re-screen's output that does not keep every one of them (same id and role, naming the
   * same source: by a stated DOI or arXiv ID, or by URL; go-v2.2), so the output is read against them here too, where the model can still correct it. Absent
   * otherwise and never defaulted, as `submit` below.
   */
  priorLeads: z.array(priorLeadSchema).min(1).max(20).optional(),
  /** Present on a lead-reporting task given the source access rule (go-v2.2); absent otherwise. */
  exclusions: exclusionsSchema.optional(),
  /**
   * Present, and true, when the CH-owned `submit` tool is offered to this execution (R6). It is absent
   * otherwise and never defaulted: a saved request is compared with its own bytes, so parsing must not add
   * a field to one that was prepared before the tool existed.
   */
  submit: z.literal(true).optional(),
  statementCheck: z.literal(true).optional(),
  /**
   * Client-go S (go-v2.25): an inventory scout's retrieval allowance, searches and fetches together. A scout with
   * none is given no retrieval tools; a retrieval beyond it ends the session. Absent for every other task.
   */
  retrievalAllowance: z.number().int().min(0).max(scoutRetrievalCeiling).optional(),
  /**
   * Client-go S (L1, go-v2.25 plans): the `submit` tool's first accepted value is the only output form. The session
   * gets no final-answer schema, so it does not restate the answer; its final text is the fallback when the tool
   * accepted nothing. Absent (earlier preparations, local tasks), the final schema is sent as before.
   */
  submitOnly: z.literal(true).optional(),
  /**
   * #192: present on a solve whose profile authorizes computation when this host cannot start the computation sandbox.
   * The solve runs without computation (its request profile says none); the pinned profile and its digest are
   * unchanged. Absent otherwise and never defaulted, as `submit` above.
   */
  computationOff: z.literal('sandbox_unavailable').optional(),
  /**
   * go-v2.60: set with `computationOff` when the plan's revision lets the observation say so
   * (`observation.computationOff`); an older plan still runs the solve without computation but never reports it.
   */
  reportComputationOff: z.literal(true).optional(),
  /**
   * go-v2.69 (#193): the plan's revision lets a refused execution's failure say so (`refusal` on its record, the
   * provider's request IDs and explanation only in its body). Absent for an older plan, which reports neither.
   */
  reportRefusal: z.literal(true).optional(),
  /**
   * #147: present, and true, on a session with tools: the client can speak to it while it runs, so it is told when it
   * crosses a guidance value (`solver-notices.ts`). Claude Code then reads its input as a stream. Absent on older saved
   * requests, which run as they were prepared, and never defaulted. A repair turn has no tools and is told nothing.
   */
  notices: z.literal(true).optional(),
  /**
   * Present on a CH repair turn (R1c): the index of this request among the execution's requests (2 or more).
   * A repair session has no tools; it is given the refused output and what was wrong with it.
   */
  repair: z.number().int().min(2).max(1024).optional(),
  /**
   * Present on an API-key execution only: the limits of the one provider request this input is, as the
   * contract's `nextRequestLimits` gave them when it was built (never more than one request's ceilings, and
   * never more than the execution has left). Later requests of the same execution get theirs from the
   * launch layer before each is sent.
   */
  request: z
    .strictObject({
      jointTokens: z.number().int().min(1),
      toolCalls: z.number().int().min(0),
      searchCalls: z.number().int().min(0).nullable(),
      fetchCalls: z.number().int().min(0).nullable(),
      /** The request's own wall-clock bound, beside the execution's. */
      deadlineMs: z.number().int().min(1),
    })
    .optional(),
});
/** The limits of one provider request on an API-key execution (see `launchBlockSchema.request`). */
export type RequestAllowance = NonNullable<z.infer<typeof launchBlockSchema>['request']>;
export const launchTaskSchema = z.strictObject({
  id: idSchema,
  kind: taskRoleSchema,
  model: modelPlanSchema,
  profile: engineProfileSchema,
  problemVersionId: idSchema.nullable(),
  critiqueTarget: z.null(),
  acceptedInput: z.null(),
  solveInput: z.undefined().optional(),
  launch: launchBlockSchema,
});
export type LaunchBlock = z.infer<typeof launchBlockSchema>;
export const requestSchema = z.strictObject({
  executionId: idSchema,
  task: taskSchema,
  system: z.string().min(1),
  user: z.string().min(1),
});
export const launchRequestSchema = z.strictObject({
  executionId: idSchema,
  task: launchTaskSchema,
  system: z.string().min(1),
  user: z.string().min(1),
});
export type LaunchRequest = z.infer<typeof launchRequestSchema>;
/** Whether the client can speak to this session while it runs. */
export const takesNotices = (request: { task: object }): boolean =>
  launchOf(request)?.notices === true && launchOf(request)?.repair === undefined;
/** The launch block of a go-v2 task, or null for a go-v1 task. */
export const launchOf = (request: { task: object }): LaunchBlock | null =>
  'launch' in request.task ? (request.task as { launch: LaunchBlock }).launch : null;
export function stopOnSafetyRefusal(launch: LaunchBlock | null) {
  return (
    !!launch &&
    [
      'verify_estimate',
      'verify_statement',
      'verify_review',
      'verify_backtranslate',
      'verify_backjudge',
      'formalize',
      'novelty_check',
      'publish',
      'helper',
    ].includes(launch.outputRole)
  );
}
export type ExecutionRequest = z.infer<typeof requestSchema>;
/** Adapters execute either protocol's request; each caller sees its own request and research types. */
export type AnyRequest = ExecutionRequest | z.infer<typeof launchRequestSchema>;
export type ModelPlan = z.infer<typeof modelPlanSchema>;
export type Role = ExecutionRequest['task']['kind'];
// The go-v1.7 resolver is offered retrieval but need not use it: a clarification (`ambiguous`/`insufficient`) can be
// answered without a lookup. The server likewise requires a successful retrieval only for the novelty screen.
export const requiresRetrieval = (request: AnyRequest): boolean =>
  // A repair session (R1c) has no tools: its corrected output rests on the evidence of the session it corrects.
  !launchOf(request)?.repair &&
  // Client-go S: a menu scout's allowance is a maximum; it may rank from the pinned evidence alone.
  launchOf(request)?.retrievalAllowance === undefined &&
  ['scout', 'quick_screen', 'novelty'].includes(request.task.kind);
/** Whether this retrieval, the `count`th of the session, is beyond the task's allowance (client-go S). */
export const beyondRetrievalAllowance = (request: AnyRequest, count: number): boolean => {
  const allowance = launchOf(request)?.retrievalAllowance;
  return allowance !== undefined && count > allowance;
};
// The service allocates content references after it receives the actual bytes. A model never
// invents a preparation artifact or solve snapshot identity. B05 binds these local values.
const localPreparation = z.strictObject({
  ...preparationOutputSchema.shape,
  preparedPrompt: z
    .string()
    .min(1)
    .max(4 * 1024 * 1024),
});
const localSolve = z.strictObject({ ...solveOutputSchema.shape, snapshotId: z.null() });
const roleSchemas = {
  scout: scoutOutputSchema,
  quick_screen: quickScreenOutputSchema,
  novelty: noveltyOutputSchema,
  solve_preparation: localPreparation,
  solve: localSolve,
  critique: critiqueOutputSchema,
  // go-v1.7 `target` resolver: identifies and states a target; it never solves.
  target_resolution: targetResolutionOutputSchema,
};
const fileSchema = z.strictObject({
  path: safeRelativePathSchema.refine((value) =>
    value
      .split('/')
      .every((part) => !part.startsWith('.') && !/^(AGENTS(?:\.override)?|CLAUDE(?:\.local)?)\.md$/i.test(part))
  ),
  text: z.string().max(4 * 1024 * 1024),
});
export const returnedSchema = z.strictObject({
  result: z.discriminatedUnion('kind', [
    scoutOutputSchema,
    quickScreenOutputSchema,
    noveltyOutputSchema,
    localPreparation,
    localSolve,
    critiqueOutputSchema,
    targetResolutionOutputSchema,
  ]),
  files: z.array(fileSchema).max(providerLimits.files),
});
export type ReturnedResearch = z.infer<typeof returnedSchema>;
/** A go-v2 model-facing output, already normalized (R1a) and valid. `applied` records each normalization. */
export const launchResearchSchema = z.strictObject({
  launch: z.literal('launch-output-v1'),
  role: modelRoleSchema,
  output: z.record(z.string(), z.unknown()),
  applied: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('json_string'), path: validationIssueSchema.shape.path }),
        z.strictObject({ kind: z.literal('missing_files') }),
        z.strictObject({ kind: z.literal('source_urls'), count: z.number().int().min(1) }),
      ])
    )
    // The normalizer's own bound: every normalization it can record stays readable in the receipt.
    .max(normalizationBound + 2),
});
export type LaunchResearch = z.infer<typeof launchResearchSchema>;
// Historical inline envelopes stay unchanged; compact selections have no invented text payload.
export const researchSchema = z.union([returnedSchema, compactSolveSchema]);
export const anyResearchSchema = z.union([returnedSchema, compactSolveSchema, launchResearchSchema]);
export type ResearchResult = z.infer<typeof researchSchema>;
export type AnyResearch = ResearchResult | LaunchResearch;
export type ResearchFor<R extends AnyRequest> = R extends LaunchRequest ? LaunchResearch : ResearchResult;
export const usesCompactSolve = (profile: ExecutionProfile | undefined): boolean =>
  compactProfile(profile) && profile.role === 'solve' && !!profile.computation;
// Issue 46 B03: per-outcome structured-output branches. The provider's constrained decoding can then enforce
// the contract's outcome rules it is able to express; the zod schemas stay the only authority, and local
// validation is unchanged. Each branch keeps every field required (strict grammars), the root stays an object
// (OpenAI strict mode rejects a root anyOf), and the result becomes a nested anyOf, which every route already
// uses for nullable fields. Anthropic strict schemas allow at most 16 union-typed parameters per request, so
// branches are kept few (see test/structured-output-branches.test.mts). Where a route cannot express a rule
// (Anthropic strict tools drop maxItems, so "no alternatives" and "no unresolved leads" stay local-only there)
// the branch still narrows the other fields.
type JsonSchemaNode = Record<string, any>;
const nonNull = (node: JsonSchemaNode): JsonSchemaNode =>
  node.anyOf?.find((branch: JsonSchemaNode) => branch.type !== 'null') ?? node;
function outcomeBranches(
  result: JsonSchemaNode,
  key: string,
  branches: readonly [readonly string[], (branch: JsonSchemaNode) => void][]
): JsonSchemaNode {
  return {
    anyOf: branches.map(([values, narrow]) => {
      const branch = structuredClone(result);
      branch.properties[key] = { ...branch.properties[key], enum: [...values] };
      narrow(branch);
      return branch;
    }),
  };
}
function targetResolutionBranches(result: JsonSchemaNode): JsonSchemaNode {
  const unresolved = (branch: JsonSchemaNode) => {
    // Only a resolved outcome proposes a target; an unresolved one explains the question or what is missing.
    branch.properties.candidate = { type: 'null' };
    branch.properties.catalogChoice = { type: 'null' };
    branch.properties.note = nonNull(branch.properties.note);
  };
  return outcomeBranches(result, 'outcome', [
    [
      ['resolved'],
      (branch) => {
        // A resolved target states the candidate, has no open alternatives and does not assess difficulty.
        const candidate = structuredClone(nonNull(branch.properties.candidate));
        candidate.properties.difficulty = { type: 'null' };
        branch.properties.candidate = candidate;
        branch.properties.alternatives = { ...branch.properties.alternatives, maxItems: 0 };
      },
    ],
    [
      ['ambiguous'],
      (branch) => {
        unresolved(branch);
        // An ambiguous outcome names the competing readings.
        branch.properties.alternatives = { ...branch.properties.alternatives, minItems: 1 };
      },
    ],
    [['insufficient'], unresolved],
  ]);
}
function noveltyBranches(result: JsonSchemaNode): JsonSchemaNode {
  return outcomeBranches(result, 'verdict', [
    [
      ['check_passed'],
      (branch) => {
        // A completed pass has retrieval evidence and no unresolved or resolving leads.
        const retrieval = branch.properties.retrieval.properties;
        retrieval.sources = { ...retrieval.sources, minItems: 1 };
        retrieval.unresolvedLeads = { ...retrieval.unresolvedLeads, maxItems: 0 };
        const leads = retrieval.materialLeads;
        const allowed = (properties: JsonSchemaNode | undefined) => {
          const disposition = properties?.disposition;
          if (!disposition) return true;
          disposition.enum = disposition.enum.filter(
            (value: string) => value !== 'unresolved' && value !== 'prior_resolution'
          );
          return disposition.enum.length > 0;
        };
        if (leads?.items.anyOf) {
          // go-v1.10 (#54) lead grammar: keep only the resolving branch (one object, no extra union).
          const kept = leads.items.anyOf.filter((branch: JsonSchemaNode) => allowed(branch.properties));
          leads.items = kept.length === 1 ? kept[0] : { ...leads.items, anyOf: kept };
        } else if (leads) allowed(leads.items.properties);
      },
    ],
    // Kept as one branch to stay within the union budget; their remaining rules are enforced locally.
    [['prior_resolution_found', 'check_incomplete'], () => {}],
  ]);
}
// `outcomeBranches: false` reproduces the exact pre-issue-46 grammar. It is used only to dispatch an input that an
// earlier client prepared and the service acknowledged with that grammar, so the bytes sent stay the bytes
// acknowledged; every new preparation uses the branches.
export function outputSchema(role: Role, profile?: ExecutionProfile, outcomeBranches = true): Record<string, unknown> {
  // Zod also attaches non-enumerable helper metadata. Keep only the actual JSON wire schema.
  const schema = JSON.parse(
    JSON.stringify(
      z.toJSONSchema(
        role === 'solve' && usesCompactSolve(profile)
          ? compactSolveSchema
          : z.strictObject({ result: roleSchemas[role], files: z.array(fileSchema).max(providerLimits.files) })
      )
    )
  );
  // New profiles explicitly elicit material leads. Older pinned inputs retain their exact
  // grammar; decoding still accepts their retained receipts without invented evidence.
  // (Issue 46 B03 adds per-outcome branches for novelty/target_resolution on every format; an
  // input already acknowledged without them is dispatched unchanged via `outcomeBranches`.)
  if (['scout', 'quick_screen', 'novelty'].includes(role)) {
    const retrieval = schema.properties.result.properties.retrieval;
    // Issue 28 B05: go-v1.6 (v4) screen roles elicit material leads like go-v1.5 (v3).
    if (reliableProfile(profile)) retrieval.required.push('materialLeads');
    else delete retrieval.properties.materialLeads;
    // go-v1.10 (#54): one grammar branch per lead disposition, so constrained decoding requires full text and a
    // comparison for a resolving lead (the contract's own grammar form; the Zod schema stays the authority).
    if (settledFailureProfile(profile) && retrieval.properties.materialLeads) {
      const { $schema: _schema, ...items } = JSON.parse(
        JSON.stringify(z.toJSONSchema(materialNoveltyLeadGrammarSchema))
      );
      retrieval.properties.materialLeads = { ...retrieval.properties.materialLeads, items };
    }
  }
  // The resolver reports what it retrieved to identify the target; material novelty leads are not its task.
  if (role === 'target_resolution') delete schema.properties.result.properties.retrieval.properties.materialLeads;
  // Issue 46 B03: outputs whose validity depends on their outcome get one grammar branch per outcome.
  if (outcomeBranches && role === 'target_resolution')
    schema.properties.result = targetResolutionBranches(schema.properties.result);
  if (outcomeBranches && role === 'novelty') schema.properties.result = noveltyBranches(schema.properties.result);
  // go-v1.10 (#54): an inline (non-compact) solve result is rebuilt from the contract's fields, so it restates the
  // general text and instant rule the contract attaches to the solve result.
  if (settledFailureProfile(profile) && role === 'solve' && !usesCompactSolve(profile))
    schema.properties.result = { ...schema.properties.result, description: outputRuleText.text };
  const describe = settledFailureProfile(profile);
  const compatible = (node: Record<string, any>): Record<string, unknown> => {
    const result = { ...node };
    delete result.$schema;
    // go-v1.10 (#54): the vendored contract states its rules as field descriptions, sent only in go-v1.10
    // (execution-profile-v7) grammars. Grammar bytes are part of the acknowledged input, so every older grammar keeps
    // its exact pre-go-v1.10 bytes: descriptions are dropped there (only the schema keyword; a property named
    // `description` is a field and stays).
    if (!describe) delete result.description;
    // Contract unions are discriminated and disjoint. anyOf has identical acceptance here,
    // and is supported by native structured output. Full contract validation remains local.
    if (result.oneOf) {
      result.anyOf = result.oneOf;
      delete result.oneOf;
    }
    if ('const' in result) {
      result.enum = [result.const];
      delete result.const;
    }
    for (const key of ['properties', '$defs'])
      if (result[key])
        result[key] = Object.fromEntries(
          Object.entries(result[key]).map(([name, child]) => [name, compatible(child as Record<string, any>)])
        );
    if (result.items) result.items = compatible(result.items);
    if (result.anyOf) result.anyOf = result.anyOf.map(compatible);
    return result;
  };
  return compatible(schema);
}

// The archive canonicalizer accepts integers only. Preserve native fractional/large numeric
// usage as decimal strings; the private captured stream retains the original wire bytes.
export function archivalUsage(value: Record<string, unknown>): Record<string, unknown> {
  const result = JSON.parse(
    JSON.stringify(value, (_key, item) =>
      typeof item === 'number' && !Number.isSafeInteger(item) ? String(item) : item
    )
  );
  try {
    canonicalTransportJson(result);
  } catch {
    throw new ProviderError('invalid_output');
  }
  return result;
}
function normalizeSourceReferences(value: unknown): unknown {
  const record = (item: unknown): item is Record<string, unknown> =>
    item !== null && typeof item === 'object' && !Array.isArray(item);
  const source = (item: unknown): unknown => {
    if (!record(item) || typeof item.url !== 'string') return item;
    try {
      if (!item.url.isWellFormed()) throw new Error('Malformed source URL');
      return { ...item, url: httpUrlSchema.parse(new URL(item.url).href) };
    } catch {
      throw new ProviderError('invalid_output', 'a source URL is not an absolute http(s) URL');
    }
  };
  const sources = (item: unknown): unknown => {
    if (!record(item) || !Array.isArray(item.sources)) return item;
    return {
      ...item,
      sources: item.sources.map(source),
      ...(Array.isArray(item.materialLeads)
        ? {
            materialLeads: item.materialLeads.map((lead) =>
              record(lead) ? { ...lead, source: source(lead.source) } : lead
            ),
          }
        : {}),
    };
  };
  if (!record(value) || !record(value.result)) return value;
  const result = { ...value.result };
  if (
    result.kind !== 'scout' &&
    result.kind !== 'quick_screen' &&
    result.kind !== 'novelty' &&
    result.kind !== 'target_resolution'
  )
    return value;
  if (result.kind === 'scout' && record(result.outcome) && result.outcome.kind === 'candidate')
    result.outcome = { ...result.outcome, candidate: sources(result.outcome.candidate) };
  if (result.kind === 'quick_screen') result.candidate = sources(result.candidate);
  // The resolver's proposed statement and its retrieval evidence cite sources the same way.
  if (result.kind === 'target_resolution' && record(result.candidate)) result.candidate = sources(result.candidate);
  result.retrieval = sources(result.retrieval);
  // The contract requires WHATWG normalization before typed validation/digests.
  // Only source references change; original captured responses and other text stay intact.
  return { ...value, result };
}
const contractPathKey = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// Zod's message for a refinement declared without one; it names no rule.
const unnamedRefinement = 'Invalid input';
// Names the first failed contract rule for the operator without echoing returned text.
// Named refinements carry fixed contract-authored sentences ("A resolved target has no open
// alternatives."); a field-level one is prefixed with its schema path. Other issues are reduced
// to the schema path and issue code: strict objects reject unknown keys at their parent, so path
// keys are schema field names, and default messages that can quote returned keys
// (unrecognized_keys) are never used.
export function contractRule(error: z.ZodError): string {
  const issues: z.core.$ZodIssue[] = [];
  const collect = (list: readonly z.core.$ZodIssue[], depth: number) => {
    for (const issue of list) {
      issues.push(issue);
      if (issue.code === 'invalid_union' && depth < 4) for (const branch of issue.errors) collect(branch, depth + 1);
    }
  };
  collect(error.issues, 0);
  const printable = (text: string) => /^[\x20-\x7e]+$/.test(text);
  const location = (issue: z.core.$ZodIssue) =>
    issue.path
      .map((part, i) =>
        typeof part === 'number'
          ? `[${part}]`
          : typeof part === 'string' && contractPathKey.test(part)
            ? i
              ? `.${part}`
              : part
            : '.?'
      )
      .join('') || 'output';
  const named = issues.find(
    (issue) => issue.code === 'custom' && issue.message !== unnamedRefinement && printable(issue.message)
  );
  // Whole-result refinements (path `result`) read as the sentence alone.
  if (named) {
    const whole = named.path.length === 0 || (named.path.length === 1 && named.path[0] === 'result');
    return (whole ? named.message : `${location(named)}: ${named.message}`).slice(0, 300);
  }
  const first =
    issues.find((issue) => issue.code !== 'invalid_union' && issue.code !== 'custom') ??
    issues.find((issue) => issue.code !== 'invalid_union') ??
    issues[0];
  if (!first) return 'returned output does not match the contract';
  const code = first.code === 'custom' ? 'failed a contract refinement' : first.code.replaceAll('_', ' ');
  const expected =
    first.code === 'invalid_type' && printable(String(first.expected)) ? ` (expected ${first.expected})` : '';
  return `${location(first)}: ${code}${expected}`.slice(0, 300);
}
/** Reads returned research under the request's own protocol. */
export function parseAnyResearch<R extends AnyRequest>(request: R, value: unknown): ResearchFor<R> {
  const launch = launchOf(request);
  return (
    launch ? parseLaunchResearch(launch, value) : parseResearch(request as ExecutionRequest, value)
  ) as ResearchFor<R>;
}
export function parseResearch(request: ExecutionRequest, value: unknown): ResearchResult {
  if (Buffer.byteLength(JSON.stringify(value) ?? '') > providerLimits.returnedBytes)
    throw new ProviderError('output_limit');
  const schema =
    request.task.kind === 'solve' && usesCompactSolve(request.task.profile) ? compactSolveSchema : returnedSchema;
  const parsed = schema.safeParse(normalizeSourceReferences(value));
  if (!parsed.success) throw new ProviderError('invalid_output', contractRule(parsed.error));
  // JSON escapes can represent lone UTF-16 surrogates. Reject them before receipt persistence,
  // so malformed model text stays a recoverable invalid output rather than a storage failure.
  try {
    canonicalTransportJson(parsed.data);
  } catch {
    throw new ProviderError('invalid_output', 'returned text contains an unpaired UTF-16 surrogate');
  }
  const { result, files } = parsed.data;
  const paths = new Set(files.map((f) => transportPathKey(f.path)));
  if (result.kind !== request.task.kind)
    throw new ProviderError('invalid_output', 'the returned result kind does not match the task');
  if (
    paths.size !== files.length ||
    [...paths].some((name) =>
      name
        .split('/')
        .slice(0, -1)
        .some((_, i, parts) => paths.has(parts.slice(0, i + 1).join('/')))
    )
  )
    throw new ProviderError('invalid_output', 'returned file paths collide');
  if ('problemVersionId' in result && result.problemVersionId !== request.task.problemVersionId)
    throw new ProviderError('invalid_output', 'the returned problem version does not match the task');
  if (
    result.kind === 'critique' &&
    (result.resultRevisionId !== request.task.critiqueTarget?.resultRevisionId ||
      result.snapshotId !== request.task.critiqueTarget?.snapshotId)
  )
    throw new ProviderError('invalid_output', 'the critique names a different result revision');
  // Reuse the server's semantic solve refinements with an already-known syntactic UUID. This
  // validation-only value is never returned, persisted as a snapshot, or sent to the service.
  if (result.kind === 'solve') {
    const solve = solveOutputSchema.safeParse({ ...result, snapshotId: request.task.id });
    if (!solve.success) throw new ProviderError('invalid_output', contractRule(solve.error));
  }
  return parsed.data;
}
export type FailureKind =
  | 'missing_binary'
  | 'unsupported_version'
  | 'authentication'
  | 'unsupported_capability'
  /** K4: the provider refused the request for its length before any model call (Claude's `prompt_too_long`). */
  | 'input_too_large'
  | 'allowance_exhausted'
  | 'rate_limited'
  | 'model_rollback'
  | 'refusal'
  | 'cancelled'
  | 'timeout'
  | 'transport'
  | 'invalid_output'
  | 'tool_limit'
  | 'turn_limit'
  | 'continuation_limit'
  | 'output_limit'
  | 'output_budget'
  | 'reasoning_budget'
  | 'computation_budget'
  | 'storage'
  | 'unknown';
export class ProviderError extends Error {
  readonly kind: FailureKind;
  // A bounded, fixed description of the missing/mismatched native control or capability.
  // It never contains provider output, configuration values or local paths.
  readonly detail: string | null;
  readonly observedAt: number;
  constructor(kind: FailureKind, detail: string | null = null, observedAt = Date.now()) {
    super(`Provider execution stopped: ${kind}${detail ? ` (${detail})` : ''}.`);
    this.kind = kind;
    this.detail = detail;
    this.observedAt = observedAt;
  }
}
/** An explicit in-band provider rejection, distinct from a client-enforced budget stop. */
export class ProviderResponseError extends ProviderError {}
/**
 * #192: the computation sandbox cannot be started on this host, as recognized by name: bubblewrap refused the user or
 * network namespace it needs (see {@link sandboxRefused}), or Claude Code reported its sandbox prerequisites missing.
 * Any other startup failure is not this, and neither is a sandbox that starts but does not confine: both still fail
 * closed.
 */
export class SandboxUnavailableError extends ProviderError {
  constructor(detail: string, observedAt = Date.now()) {
    super('unsupported_capability', detail, observedAt);
  }
}
/**
 * Whether a sandbox's failed startup output names a host that refuses what bubblewrap needs: an unprivileged user
 * namespace (a kernel setting, or Ubuntu 24.04's AppArmor restriction, which refuses the uid map), the network namespace
 * for a denied network, or the /proc mount inside a container. Only these say the host cannot sandbox at all; a missing
 * binary, a configuration error, a crash or anything unrecognized is an ordinary failure.
 */
export function sandboxRefused(stderr: string): boolean {
  return /\bbwrap: (?:No permissions to creat\w* (?:a )?new namespace|(?:Creating new namespace failed|setting up [ug]id map|loopback: Failed (?:to create NETLINK_ROUTE socket|RTM_NEW\w+)|Can't mount proc on \/newroot\/proc): (?:Permission denied|Operation not permitted))\b/.test(
    stderr
  );
}
/** The contract's verdict on an invalid go-v2 output: schema paths and rule names, never returned text. */
export class LaunchOutputError extends ProviderError {
  readonly issues: readonly ValidationIssue[];
  readonly applied: readonly Normalization[];
  constructor(issues: readonly ValidationIssue[], applied: readonly Normalization[]) {
    super('invalid_output', issueText(issues).slice(0, 400));
    this.issues = issues;
    this.applied = applied;
  }
}
/**
 * Reads a go-v2 output: normalize (R1a), then validate in full against the role's schema and the task's
 * frozen input. `producedFiles` is the number of captured files when the caller knows it.
 */
export function parseLaunchResearch(
  launch: LaunchBlock,
  value: unknown,
  producedFiles: number | null = null
): LaunchResearch {
  if (Buffer.byteLength(JSON.stringify(value) ?? '') > providerLimits.returnedBytes)
    throw new ProviderError('output_limit');
  // `value` is always what the model returned. Nothing in it can mark itself as already read: a receipt is
  // checked by `checkLaunchReceipt`, which only the receipt reader calls.
  const read = readOutput(
    launch.outputRole,
    value,
    launch.context,
    producedFiles,
    launch.priorLeads,
    launch.catalogTargets,
    launch.exclusions,
    launch.namedTargets,
    launch.grammar
  );
  if (!read.valid) throw new LaunchOutputError(read.issues, read.applied);
  try {
    canonicalTransportJson(read.value);
  } catch {
    throw new LaunchOutputError([{ path: '(root)', rule: 'field_shape' }], read.applied);
  }
  return {
    launch: 'launch-output-v1',
    role: launch.outputRole,
    output: read.value as Record<string, unknown>,
    applied: read.applied,
  };
}
/**
 * A research value read back from this client's own receipt: it has the receipt's shape, and its output is
 * still valid for the task as stored, with nothing left to normalize. Its recorded normalizations are kept.
 */
export function checkLaunchReceipt(launch: LaunchBlock, value: unknown): LaunchResearch {
  const stored = launchResearchSchema.safeParse(value);
  if (!stored.success || stored.data.role !== launch.outputRole) throw new ProviderError('storage');
  const read = readOutput(
    launch.outputRole,
    stored.data.output,
    launch.context,
    null,
    launch.priorLeads,
    launch.catalogTargets,
    launch.exclusions,
    launch.namedTargets,
    launch.grammar
  );
  if (
    !read.valid ||
    read.applied.length ||
    // go-v2.2 (#67 H05): a receipt kept from go-v2.1 has no field go-v2.2 adds at its default; it is compared so.
    canonicalTransportJson(withoutRevisionDefaults(read.value)) !==
      canonicalTransportJson(withoutRevisionDefaults(stored.data.output))
  )
    throw new ProviderError('storage');
  return stored.data;
}
// Native harness versions are recorded, never gated. A behaviour check that fails names
// the control/capability and the observed version, so the operator knows what to fix.
export function capabilityError(harness: 'Codex' | 'Claude Code', capability: string, version: string | null) {
  return new ProviderError(
    'unsupported_capability',
    `${harness} ${version ?? 'version unavailable'}: missing or mismatched ${capability}`
  );
}
// Annotate a detail-free capability failure with the harness/version context once.
export function withHarness(error: unknown, harness: 'Codex' | 'Claude Code', version: string | null): unknown {
  if (!(error instanceof ProviderError) || error.kind !== 'unsupported_capability') return error;
  if (error.detail?.startsWith(`${harness} `)) return error;
  const named = capabilityError(harness, error.detail ?? 'native capability', version);
  if (error instanceof SandboxUnavailableError) return new SandboxUnavailableError(named.detail!, error.observedAt);
  return new ProviderError(named.kind, named.detail, error.observedAt);
}
/** The longest turn text the Codex app-server accepts, in characters (its `input_too_large` refusal). */
export const codexTurnInputChars = 1_048_576;
/** Room a turn keeps for its headings and any runtime note appended to the user text. */
export const turnSlackChars = 32 * 1024;
// A harness version is provenance: any bounded token printed by the official CLI.
export const harnessVersionPattern = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
export interface HarnessProvenance {
  readonly harness: 'codex' | 'claude';
  readonly command: string;
  readonly path: string | null;
  readonly version: string;
  readonly preparedVersion: string;
  readonly initializedVersion: string | null;
}
/** The texts of a provider error that can say what failed. */
function failureParts(value: unknown): string[] {
  // Native result envelopes also contain research and numeric usage. Only error fields can
  // classify failure; 401/429 tokens or elapsed milliseconds are not HTTP statuses.
  const parts: string[] = [];
  const visit = (item: unknown, depth: number): void => {
    if (depth > 5) return;
    if (typeof item === 'string') parts.push(item.slice(0, 16384));
    else if (Array.isArray(item)) for (const error of item.slice(0, 128)) visit(error, depth + 1);
    else if (item && typeof item === 'object') {
      const error = item as Record<string, unknown>;
      for (const key of [
        'type',
        'subtype',
        'code',
        'errorCode',
        'codexErrorInfo',
        'error',
        'errors',
        'message',
        'httpConnectionFailed',
        'responseStreamConnectionFailed',
        'responseStreamDisconnected',
        'responseTooManyFailedAttempts',
      ])
        visit(error[key], depth + 1);
      for (const key of ['cyberPolicy', 'misalignmentPolicy', 'content_filter'])
        if (Object.hasOwn(error, key)) parts.push(key);
      for (const key of ['status', 'statusCode', 'httpStatusCode'])
        if (error[key] === 401 || error[key] === 429) parts.push(`http_status_${error[key]}`);
    }
  };
  visit(value, 0);
  return parts;
}
const statesOutputCap = (parts: readonly string[]) =>
  parts.some(
    (part) => part === 'max_output_tokens' || part === 'Incomplete response returned, reason: max_output_tokens'
  );
/**
 * HB33: whether a provider error is its cap on one response's output. A session or context out of room, and this
 * client's own capture bounds, are `output_limit` too, and are not.
 */
export const isOutputCap = (value: unknown) =>
  classifyFailure(value) === 'output_limit' && statesOutputCap(failureParts(value));
// Classification never grants retry permission. Even an auth/rate error may follow earlier tool
// work; dispatch certainty is tracked separately and unknown work is never blindly repeated.
export function classifyFailure(value: unknown): FailureKind {
  const parts = failureParts(value);
  const text = parts.join('\n');
  // Bare "refused" also appears in connection errors; it is not a model-policy signal.
  // A policy signal takes precedence even when the same envelope also has a retryable HTTP status.
  if (
    /refusal|content_filter|content.?policy|usage.?policy|invalid prompt[^\n]*flagged|flagged[_ -]?prompt|prompt[_ -]?flagged|flagged as potentially violating|cyberPolicy|misalignmentPolicy/i.test(
      text
    )
  )
    return 'refusal';
  if (parts.includes('error_max_turns')) return 'turn_limit';
  if (parts.includes('max_uses_exceeded')) return 'tool_limit';
  if (statesOutputCap(parts)) return 'output_limit';
  if (/error_max_structured_output_retries/.test(text)) return 'invalid_output';
  // K4: a request refused for its length is neither a capability nor a transport fault: the same input fails again.
  if (/prompt_too_long|prompt is too long|input_too_large|request_too_large/i.test(text)) return 'input_too_large';
  if (/model.?rerout|model.?rollback/i.test(text)) return 'model_rollback';
  if (
    /usageLimitExceeded|insufficient_quota|billing_error|credit balance|usage limit|allowance|out.of.*credits|credits_required|extra_usage_disabled/i.test(
      text
    )
  )
    return 'allowance_exhausted';
  if (/rate_limit|rateLimit|too many requests|http_status_429/i.test(text)) return 'rate_limited';
  if (
    /authentication_(error|failed)|oauth_org_not_allowed|account_on_hold|verification_required|cloud_credential_error|unauthorized|not logged in|invalid.*api.?key|auth.*expired|http_status_401/i.test(
      text
    )
  )
    return 'authentication';
  if (/model_not_found|invalid_request|badRequest/.test(text)) return 'unsupported_capability';
  if (/contextWindowExceeded|sessionBudgetExceeded/.test(text)) return 'output_limit';
  return 'transport';
}
export interface ExecutionIdentity {
  readonly executionId: string;
  readonly taskId: string;
  readonly requestedModel: string;
  readonly requestedEffort: string;
  readonly effectiveModel: string | null;
  readonly effectiveEffort: string | null;
  readonly sessionId: string | null;
  readonly requestId: string | null;
}
export type ProviderEvent =
  | { kind: 'identity'; identity: ExecutionIdentity }
  | { kind: 'activity'; activity: 'starting' | 'retrieval' | 'returning' | 'retrying'; toolCalls: number }
  // Client #41: display only, at most about once a second; nothing decides anything from it.
  | { kind: 'progress'; progress: LiveProgress }
  | { kind: 'stop'; reason: FailureKind }
  // Private provenance for the journal; workflow coordination never presents it.
  | { kind: 'harness'; harness: HarnessProvenance }
  // #179 W8o: a Linux computing session starts without its memory limit, and why; the run output says so once.
  | { kind: 'memory'; failure: MemoryScopeFailure };
/**
 * #67 H01: one model response the provider's safeguards stopped (Claude Code's `stop_reason: refusal`). The
 * category and explanation are the provider's own fixed labels, kept bounded; `continued` says whether the
 * harness then continued the session with the refusal noted. Never the refused content.
 */
export const launchRefusalLimit = 8;
export const launchRefusalSchema = z.strictObject({
  category: z
    .string()
    .regex(/^[a-z0-9_]{1,100}$/)
    .nullable(),
  explanation: z.string().min(1).max(500).nullable(),
  continued: z.boolean(),
});
export type LaunchRefusal = z.infer<typeof launchRefusalSchema>;
/** #193: a provider's identifier of one request (Claude Code's `request_id`, `req_…`), as it gave it. */
export const providerRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
/** What a go-v2 execution adds to its receipt: the counts and causes the delivery record states. */
const capacityStopSchema = z.strictObject({
  reason: z.enum(['volume_allowance', 'host_reserve', 'already_reserved', 'evidence_reserve']),
  root: z.enum(['research', 'runtime', 'combined', 'evidence']),
  observed: z.number().int().nonnegative(),
  bound: z.number().int().nonnegative(),
});
export type CapacityStop = z.infer<typeof capacityStopSchema>;
const scratchFileSchema = z.strictObject({
  root: z.enum(['research', 'runtime']),
  path: safeRelativePathSchema,
  bytes: z.number().int().nonnegative(),
});
export type ScratchFile = z.infer<typeof scratchFileSchema>;
/**
 * The guidance values a running session is told of: counts that are observed and never stop it. `requests` is not one:
 * the record counts the turns ColdHarvest issues there, which no model crosses by its own calls.
 */
export const observedLimits = [
  'jointTokens',
  'toolCalls',
  'searchCalls',
  'fetchCalls',
  'maxCommands',
  'maxFiles',
] as const;
export type NoticeLimit = (typeof observedLimits)[number];
/** #147: one thing the client told a running session, and whether the model answered after it was handed over. */
const noticeFields = { at: z.iso.datetime({ precision: 3 }), text: z.string().min(1).max(2000), read: z.boolean() };
export const noticeRecordSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('guidance'),
    limit: z.enum(observedLimits),
    value: z.number().int().min(0),
    observed: z.number().int().min(0),
    ...noticeFields,
  }),
  z.strictObject({ kind: z.literal('empty_commands'), observed: z.number().int().min(0), ...noticeFields }),
]);
export type NoticeRecord = z.infer<typeof noticeRecordSchema>;
export const launchOutcomeSchema = z.strictObject({
  /** Present only when the session was told something. */
  notices: z.array(noticeRecordSchema).min(1).max(16).optional(),
  /** Present only when a run of commands that do nothing ended the session (`emptyCommandLimit`). */
  emptyCommandStop: z.literal(true).optional(),
  largestScratchFile: scratchFileSchema.optional(),
  capacityStop: capacityStopSchema.optional(),
  diagnosticStop: z.enum(['cleanup_unconfirmed', 'hard_limit']).optional(),
  /** Requests the harness sent, when the stream shows them. */
  requests: z.number().int().min(0).nullable(),
  /** The harness's own structured-output retries: each one spent a correction (R1c). */
  harnessRetries: z.number().int().min(0),
  /** The last invalid output's failed paths and rules, when the output contract is the stop cause (R1d). */
  issues: z.array(validationIssueSchema).max(64),
  /** The harness's terminal status when it named a cause (R1b), for example its retry exhaustion. */
  terminalStatus: z
    .string()
    .regex(/^[a-z0-9_]{1,100}$/)
    .nullable(),
  /** R4: whether any provider output frame was captured before the process ended. */
  outputCaptured: z.boolean(),
  /**
   * R6: what the `submit` tool's own server recorded, and whether the retained output is its first accepted
   * submission (otherwise it is the final envelope). Both are present only on a receipt of an execution
   * that offered the tool, and neither is defaulted: a receipt is verified against the digest of its own
   * bytes, so parsing must not add a field to one written before the tool existed.
   */
  submissions: z
    .strictObject({
      calls: z.number().int().min(0),
      accepted: z.number().int().min(0),
      rejected: z.number().int().min(0),
    })
    .optional(),
  submitted: z.boolean().optional(),
  /**
   * R1c: whether the retrieval evidence the role requires was complete when this session ended. A repair
   * turn has no tools, so its corrected output rests on the evidence of the session it corrects.
   */
  evidenced: z.boolean().optional(),
  /**
   * A solve's pre-attempt rating checkpoint as the stream showed it: the first one found and whether it was
   * stated first (in the first assistant message, before any tool call), or null when none was found. Present only on a solve receipt written by
   * a client that looks for it, and never defaulted: an older receipt is delivered as it was then.
   */
  preAttempt: z
    .strictObject({
      rating: ratingSchema,
      first: z.boolean(),
    })
    .nullable()
    .optional(),
  /**
   * #57 R3a/R3c: frames the adapter did not know (kept in the private capture and skipped) and the harness's
   * own transport retry notices. Each is present only when at least one was counted.
   */
  unknownFrames: z.number().int().min(1).optional(),
  transportRetries: z.number().int().min(1).optional(),
  /** HB33: the session ended at the provider's cap on one response's output, not at another `output_limit`. */
  outputCapped: z.literal(true).optional(),
  /**
   * #67 H01: each model response the provider's safeguards stopped, with the category and explanation the
   * provider gave, and whether the harness then continued the session. Present only when one was seen.
   */
  refusals: z.array(launchRefusalSchema).min(1).max(launchRefusalLimit).optional(),
  /**
   * #193: the provider's request IDs of the refused requests (Claude Code's `request_id`), in order, each once. Private:
   * it stays in this receipt and is never uploaded with the public evidence.
   */
  refusalRequestIds: z.array(providerRequestIdSchema).min(1).max(launchRefusalLimit).optional(),
  /**
   * #193 (go-v2.69): whether no response of the session completed before the refused response that stood last: every
   * response before it was refused too. Thinking on the refused response itself is not output. Present with `refusals`.
   */
  refusedBeforeOutput: z.boolean().optional(),
  /**
   * U1c (go-v2.32): when the usage window the provider reported exhausted resets, from its own rate-limit report.
   * Private account telemetry: it stays in this receipt and the local journal and is never uploaded.
   */
  usageResetsAt: z.iso.datetime({ precision: 3 }).optional(),
  /** When the execution ended, by the client's clock. Stated once, so every later delivery is the same bytes. */
  endedAt: z.iso.datetime({ precision: 3 }),
});
export type LaunchOutcome = z.infer<typeof launchOutcomeSchema>;
export interface ExecutionOutcome<S extends AnyResearch = ResearchResult> {
  readonly identity: ExecutionIdentity;
  readonly state: 'returned' | 'rejected_before_execution' | 'unknown' | 'interrupted';
  readonly failure: FailureKind | null;
  readonly research: S | null;
  // go-v2 executions only.
  readonly launch?: LaunchOutcome | undefined;
  readonly observedTools: readonly string[];
  readonly usage: Readonly<Record<string, unknown>> | null;
  readonly profile?: ProfileObservation | undefined;
  readonly reportedUsage?: ReportedUsage | undefined;
  // Local-only fixed text: a named capability failure (with harness version), or the failed
  // contract rule of an invalid output (never returned text). Never sent centrally.
  readonly detail?: string | undefined;
  // Version of the native harness that actually ran (may differ from the prepared version).
  readonly harnessVersion?: string | undefined;
  // go-v1.10 (#54) API-key routes: the provider's terminal response frame was received, so the execution definitely
  // ended (settled-failure evidence). Absent for native routes, which bind their own terminal event.
  readonly responseTerminal?: true | undefined;
  // A computation solve's private record (computation.json beside the receipt), bound by digest.
  readonly computation?: { readonly recordSha256: string } | undefined;
  readonly directory: string;
}
export interface PreparedExecution<R extends AnyRequest = ExecutionRequest> {
  readonly runtimeCapabilities?: RuntimeCapabilities;
  readonly request: R;
  readonly directory: string;
  readonly input: string;
  readonly inputSha256: string;
  readonly adapterVersion: string;
  readonly controls: Readonly<Record<string, unknown>>;
}
export interface ProviderExecutor {
  checkProfiles?(profiles: readonly ExecutionProfile[], signal: AbortSignal): Promise<void>;
  prepare(request: ExecutionRequest, signal: AbortSignal): Promise<PreparedExecution>;
  dispatch(
    prepared: PreparedExecution,
    signal: AbortSignal,
    events?: (event: ProviderEvent, signal: AbortSignal) => Promise<void>,
    privateInput?: PrivateInputSink
  ): Promise<ExecutionOutcome>;
  cancel(executionId: string): void;
  recoverKnown(prepared: PreparedExecution): Promise<ExecutionOutcome | null>;
}

// Full authentication-free HTTP input. A continuation is the same logical execution,
// but its new exact context needs a durable private acknowledgment before another call.
export interface PrivateSubmission {
  readonly sequence: number;
  readonly input: string;
  readonly inputSha256: string;
}
export type PrivateInputSink = (submission: PrivateSubmission, signal: AbortSignal) => Promise<void>;
export type LaunchPrepared = PreparedExecution<LaunchRequest>;
export type LaunchExecutionOutcome = ExecutionOutcome<LaunchResearch>;
/** The same adapters, entered with a go-v2 request. A go-v1 caller never sees these types. */
export interface LaunchExecutor {
  /** A trusted upper bound in API-equivalent micro-USD for an entire execution, including hidden
   * requests, tool calls and harness retries. Undefined or null means capped checks cannot dispatch. */
  checkSpendUpperBound?(provider: string, modelId: string): number | null;
  /** Account for a computed solve's local upload copies on the same volumes as concurrent solves. */
  reserveSolveUpload?(
    directory: string,
    bytes: number,
    staging?: { directory: string; bytes: number }
  ): Promise<{ release(): Promise<void> }>;
  /** Source-only adapter bookkeeping for preparations abandoned before dispatch. No provider operation. */
  releasePreparedLaunch?(): Promise<void>;
  /** Recheck offline proof tools on an acknowledged preparation with no dispatch marker. */
  recheckPreparedProof?(prepared: LaunchPrepared, signal: AbortSignal): Promise<'replace' | void>;
  /**
   * #192: whether this host can start the computation sandbox a solve with this profile needs, checked with the real
   * harness, permission profile and launch flags of the solve's own request, before it is prepared. `unavailable` only when the sandbox cannot start;
   * any other readiness failure is thrown, as preparation would throw it. Absent: computation is assumed available.
   */
  solveSandbox?(
    request: LaunchRequest,
    signal: AbortSignal
  ): Promise<{ available: true } | { available: false; detail: string }>;
  prepareLaunch(request: LaunchRequest, signal: AbortSignal): Promise<LaunchPrepared>;
  /**
   * A new execution of an input that was already prepared and accepted (the automatic retry): the same
   * request, controls, adapter version and input bytes under a new execution id. Nothing is probed again.
   */
  adoptLaunch(previous: LaunchPrepared, executionId: string): Promise<LaunchPrepared>;
  dispatchLaunch(
    prepared: LaunchPrepared,
    signal: AbortSignal,
    events?: (event: ProviderEvent, signal: AbortSignal) => Promise<void>
  ): Promise<LaunchExecutionOutcome>;
  cancel(executionId: string): void;
  recoverLaunch(prepared: LaunchPrepared): Promise<LaunchExecutionOutcome | null>;
}

/** A stated reset in unix seconds, before 2100; anything else (milliseconds, a corrupt value) states none. */
const resetInstant = (seconds: unknown): number | null =>
  typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds < 4_102_444_800
    ? seconds * 1000
    : null;
const latest = (instants: readonly (number | null)[]): string | null => {
  const known = instants.filter((value): value is number => value !== null);
  return known.length ? new Date(Math.max(...known)).toISOString() : null;
};
/**
 * U1c: when an exhausted Claude usage window resets, from a `rate_limit_event`'s `rate_limit_info` (`resetsAt` in unix
 * seconds): the rejected report's own, else the latest of its rejected windows. Null when nothing is rejected.
 */
export function claudeUsageReset(info: unknown): string | null {
  if (!info || typeof info !== 'object') return null;
  const value = info as { status?: unknown; resetsAt?: unknown; unifiedWindows?: unknown };
  if (value.status === 'rejected' && resetInstant(value.resetsAt) !== null)
    return latest([resetInstant(value.resetsAt)]);
  const windows =
    value.unifiedWindows && typeof value.unifiedWindows === 'object' ? Object.values(value.unifiedWindows) : [];
  return latest(
    windows.map((window) =>
      window && typeof window === 'object' && (window as { status?: unknown }).status === 'rejected'
        ? resetInstant((window as { resetsAt?: unknown }).resetsAt)
        : null
    )
  );
}
/**
 * U1c: when an exhausted Codex usage window resets, from an `account/rateLimits/updated` notification's
 * `rateLimits` (`primary` and `secondary`, `resetsAt` in unix seconds): the latest of the windows used up. Null when
 * none is.
 */
export function codexUsageReset(params: unknown): string | null {
  const limits = params && typeof params === 'object' ? (params as { rateLimits?: unknown }).rateLimits : null;
  if (!limits || typeof limits !== 'object') return null;
  const { primary, secondary } = limits as { primary?: unknown; secondary?: unknown };
  return latest(
    [primary, secondary].map((window) => {
      if (!window || typeof window !== 'object') return null;
      const { usedPercent, resetsAt } = window as { usedPercent?: unknown; resetsAt?: unknown };
      return typeof usedPercent === 'number' && usedPercent >= 100 ? resetInstant(resetsAt) : null;
    })
  );
}
