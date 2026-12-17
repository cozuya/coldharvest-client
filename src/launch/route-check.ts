// The route check (#57 R7c): each subscription route of a plan runs one trivial task, with its real model and
// effort and the real output schema of a role it serves, so that a changed harness, a login that lapsed, a
// model or effort the harness no longer honours, or a schema the model cannot fill is found before research
// is started on that route. It is a local run of the harness: nothing is dispatched, registered or delivered
// to the service, and no attempt is involved. The check calls the provider, so it is only ever run when the
// participant asks for it.
import { probeVerdict, settingRefused } from './model-access.ts';
import { completedSubmission } from './submit.ts';
import path from 'node:path';
import { CONTRACT_SOURCE } from '../service/contracts.ts';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  budgetInstructions,
  executionProfileSchema,
  modelOutputGrammar,
  publicationDocumentPaths,
  publicationTurns,
  researchContractRevision,
  supportsDeclaredStatus,
  submitInstructions,
  submitToolDefinition,
  type ExecutionProfile,
  type NoveltyLane,
  type PublicationLane,
  type VerificationLanes,
} from '@coldharvest/contracts/go-v2';
import { PrivateStore, PrivateStoreError } from '../persistence/private-store.ts';
import type { LaunchExecutionOutcome, LaunchExecutor } from '../providers/types.ts';
import {
  aggregateExceedsResponses,
  readUsageReport,
  unattributedBound,
  unpricedWebCalls,
  searchMicrousd,
} from '../providers/usage-report.ts';
import { launchRequest, type TaskInstructions } from './engine.ts';
import type { LaunchTask } from './session.ts';

/**
 * The roles a route can be checked with, most telling first: one that must retrieve, then one that need not.
 * A frontier route that serves only solves and critiques is checked with the critique's schema. go-v2.26: the scout
 * runs at the models policy's own effort (`roleEfforts.scout`, `medium` in revision 21), a route no other role serves;
 * it is checked last, with the scout's own schema.
 */
const planCheckRoles = ['novelty', 'quick_screen', 'solve_preparation', 'critique', 'scout'] as const;
const checkRoles = [...planCheckRoles, 'novelty_check', 'formalize', 'publish'] as const;
type CheckRole = (typeof checkRoles)[number];
export interface CheckRoute {
  provider: 'openai' | 'anthropic';
  modelId: string;
  effort: string;
  role: CheckRole;
  profile: ExecutionProfile;
  /** #179: a model access probe (`probeRoute`): the model only has to answer. */
  access?: true;
  /** #179 W8h: an access probe's lane effort, which `checkAccess` runs at once more when its own was refused. */
  laneEffort?: string;
}
const routeKey = (route: { provider: string; modelId: string; effort: string }) =>
  `${route.provider}\0${route.modelId}\0${route.effort}`;
/**
 * The subscription routes of a plan, one entry per provider, model and effort, each with the role it is
 * checked with. A route that serves none of the checkable roles is left out (and named by `uncheckedRoutes`).
 */
export function checkRoutes(profiles: readonly ExecutionProfile[]): CheckRoute[] {
  const routes = new Map<string, CheckRoute>();
  for (const role of planCheckRoles)
    for (const profile of profiles) {
      const { provider, mode, modelId, effort } = profile.model;
      if (mode !== 'subscription' || profile.role !== role || (provider !== 'openai' && provider !== 'anthropic'))
        continue;
      const route: CheckRoute = { provider, modelId, effort, role, profile };
      if (!routes.has(routeKey(route))) routes.set(routeKey(route), route);
    }
  return [...routes.values()];
}
export function noveltyCheckRoutes(lanes: readonly NoveltyLane[]): CheckRoute[] {
  return lanes.flatMap(({ profile, outputRole }) => {
    const { provider, modelId, effort, mode } = profile.model;
    return mode === 'subscription' && (provider === 'openai' || provider === 'anthropic')
      ? [{ provider, modelId, effort, profile, role: outputRole }]
      : [];
  });
}
export function verificationCheckRoutes(lanes: readonly VerificationLanes[]): CheckRoute[] {
  return lanes.flatMap(({ proof: { profile } }) => {
    const { provider, modelId, effort, mode } = profile.model;
    return mode === 'subscription' && (provider === 'openai' || provider === 'anthropic')
      ? [{ provider, modelId, effort, profile, role: 'formalize' as const }]
      : [];
  });
}
export function publicationCheckRoutes({ profile }: PublicationLane): CheckRoute[] {
  const { provider, modelId, effort, mode } = profile.model;
  return mode === 'subscription' && (provider === 'openai' || provider === 'anthropic')
    ? [{ provider, modelId, effort, profile, role: 'publish' }]
    : [];
}
/** API-key routes are outside the subscription route check, even when model and effort coincide. */
export function uncheckedApiKeyRoutes(profiles: readonly ExecutionProfile[]): ExecutionProfile['model'][] {
  const routes = new Map<string, ExecutionProfile['model']>();
  for (const { model } of profiles) {
    if (model.mode === 'api_key') routes.set(routeKey(model), model);
  }
  return [...routes.values()];
}

/** Subscription routes of the plan that no checkable role runs on, as `provider model effort`. */
export function uncheckedRoutes(profiles: readonly ExecutionProfile[]): string[] {
  const checked = new Set(checkRoutes(profiles).map(routeKey));
  return [
    ...new Set(
      profiles
        .filter((profile) => profile.model.mode === 'subscription')
        .filter((profile) => !checked.has(routeKey(profile.model)))
        .map((profile) => `${profile.model.provider} ${profile.model.modelId} ${profile.model.effort}`)
    ),
  ];
}

/**
 * The identifiers a check task's output must repeat. The contract binds an output to its task by them, and a
 * model can only repeat what it was shown: they are part of the task input, under the output's field names.
 * Only fields the role's output schema has are named: a critique's output has no `targetVersionId`, and the
 * schema refuses a field it does not have.
 */
type CheckBindings =
  | Record<string, never>
  | { targetVersionId: string }
  | { resultRevisionId: string; snapshotId: string };
/**
 * The limits of a check task: the route's own, and never more than a small task needs. They are what the
 * model is told (the budget text). On a go-v2 subscription route the adapter observes its counts and stops
 * an execution only at its deadline (#57 R2), and the spend of a running harness cannot be stopped at an
 * amount: the ledger is priced when the execution ends. So the check enforces two of these itself: the
 * deadline, through the profile, and the tool calls, by stopping the execution when the adapter reports one
 * more than the limit (`checkRoute`). Requests, searches and fetches are bounded by the tool calls.
 */
export const checkTaskLimits = { requests: 12, toolCalls: 8, searchCalls: 4, fetchCalls: 4, deadlineMs: 10 * 60_000 };
/**
 * #179: an access probe's limits, as the model is told them: one short answer, through the submit tool, with no
 * retrieval. The fewest requests a profile may allow are one above its repair reserve (and never fewer than 3). A
 * subscription harness enforces no token cap (its usage is observed), so the output budget is the one it is told.
 */
const accessProbeLimits = (profile: ExecutionProfile) => ({
  requests: Math.max(3, profile.turns.reservedRequests + 1),
  toolCalls: 2,
  searchCalls: 0,
  fetchCalls: 0,
  deadlineMs: 3 * 60_000,
  jointTokens: 4096,
});
function checkProfile({ role, profile, access }: CheckRoute): ExecutionProfile {
  const { limits } = profile;
  const least = (own: number | null, most: number) => (own === null ? null : Math.min(own, most));
  const most = access ? accessProbeLimits(profile) : checkTaskLimits;
  return executionProfileSchema.parse({
    ...profile,
    // Cap-only policies predate publication turns. The canary describes the attempt it will actually make.
    turns: role === 'publish' ? publicationTurns : profile.turns,
    limits: {
      ...limits,
      requests: Math.min(limits.requests, most.requests),
      toolCalls: Math.min(limits.toolCalls, most.toolCalls),
      searchCalls: least(limits.searchCalls, most.searchCalls),
      fetchCalls: least(limits.fetchCalls, most.fetchCalls),
      deadlineMs: Math.min(limits.deadlineMs, most.deadlineMs),
      ...(access && { jointTokens: least(limits.jointTokens, accessProbeLimits(profile).jointTokens) }),
    },
  });
}
const bindingRule =
  ' The task input has an object `outputBindings`: copy each identifier in it, unchanged, into the output field of the same name.';
/** What the model is asked: a task that needs at most one retrieval and fills the role's real schema. */
const checkTask: Record<CheckRole, { instructions: string; context: Record<string, unknown> }> = {
  novelty: {
    instructions:
      'This is a route check, not research. The task input names a famous theorem that was proved long ago. Make one web search that confirms it was proved, then return your output for it.' +
      bindingRule,
    context: {
      routeCheck: true,
      target: {
        title: "Fermat's Last Theorem",
        statement: 'There are no positive integers x, y, z and n > 2 with x^n + y^n = z^n.',
        successStandard: 'A complete proof or a counterexample.',
      },
    },
  },
  novelty_check: {
    instructions:
      'For this route check, make one web search for the published proof and return a short post-solve novelty assessment with the source and what you could read.',
    context: {
      routeCheck: true,
      problem: {
        title: "Fermat's Last Theorem",
        statement: 'There are no positive integers x, y, z and n > 2 with x^n + y^n = z^n.',
      },
      claim: { statement: 'Fermat’s Last Theorem holds.', outcome: 'standard_met' },
      lookups: [],
      lean: [],
    },
  },
  formalize: {
    instructions:
      'This is a subscription route check. Use only the structured submit tool. Submit a short summary saying this was a route check and an empty files list. There is no theorem or proof project to work on.',
    context: { routeCheck: true },
  },
  publish: {
    instructions:
      'This is a publication route check. Submit a short synthetic slug and put the sentence "Publication route check." in every listed document field. Set NOTICE to null. There is no real project and nothing is created.',
    context: { routeCheck: true, documents: publicationDocumentPaths },
  },
  scout: {
    instructions:
      'This is a route check, not research. The task input has an inventory menu of one entry, a famous theorem that was proved long ago. Do not search or read anything. Return your output with the outcome no_target and a one-sentence reason saying that this was a route check, empty menu notes, one verdict for that entry (no source, crowding and Lean suitability unknown, no adjustments, 1 star, usableStatement true), a one-sentence ranking summary, and a retrieval record with no sources and no leads.',
    // The ranked menu a GO scout is given (go-v2.27), in its smallest form: the grammar, the submit tool and the
    // significance binding are the real task's. It allows no retrieval, as a complete menu does.
    context: {
      routeCheck: true,
      targetSource: {
        mode: 'inventory',
        requested: 'inventory',
        retrievalAllowance: 0,
        menu: {
          sha256: 'route-check',
          entries: [
            {
              partId: 'route-check:euclid#main#a',
              statement: 'There are infinitely many prime numbers.',
              content: { signals: { significance: 3 } },
            },
          ],
        },
      },
    },
  },
  quick_screen: {
    instructions:
      'This is a route check, not research. Make one web search for a public list of open problems, then return your output with the verdict no_target and a one-sentence reason saying that this was a route check.',
    context: { routeCheck: true },
  },
  solve_preparation: {
    instructions:
      'This is a route check, not research. Return your output with a prepared prompt of one sentence saying that this was a route check.' +
      bindingRule,
    context: { routeCheck: true },
  },
  critique: {
    instructions:
      'This is a route check, not research. There is no result to review and no finding. Return your output with the verdict inconclusive, the target match unclear, no finding reviews and no objections, and say in the notes that this was a route check.' +
      bindingRule,
    context: { routeCheck: true },
  },
};
/**
 * #179: a model access probe learns only whether the model answers (`probeVerdict`), so it asks for the shortest output
 * at once, with no retrieval and no deliberation.
 */
const accessProbeInstructions =
  'This is a model access check, not research. Do not search, read or call any tool other than the submit tool, and do not deliberate. Submit at once the shortest output the schema accepts, saying in each text field only that this was an access check.';
/** The instructions of a check task, built from the contract exactly as the service builds a task's. */
function checkInstructions(
  route: CheckRoute,
  profile: ExecutionProfile,
  bindings: CheckBindings,
  today: string
): TaskInstructions {
  // go-v2.27: the scout is checked with the ranked menu grammar a GO scout is given.
  const task = route.role === 'scout' ? { inventoryMenu: true } : undefined;
  const grammar = modelOutputGrammar(route.role, route.provider, 'subscription', researchContractRevision, task);
  return {
    // #179: an access probe asks for no status line: each tool call before the answer is one more model turn.
    instructions: route.access
      ? accessProbeInstructions
      : checkTask[route.role].instructions +
        (supportsDeclaredStatus(researchContractRevision, route.role, 'subscription')
          ? ' For this route check, first call the separate status tool once with a brief public activity line, then complete the task.'
          : ''),
    budget: budgetInstructions(profile),
    submit: {
      instructions: submitInstructions,
      tool: submitToolDefinition(route.role, route.provider, 'subscription', researchContractRevision, task),
    },
    suppliedPolicies: [],
    context: Object.keys(bindings).length
      ? { ...checkTask[route.role].context, outputBindings: bindings }
      : checkTask[route.role].context,
    currentDate: today,
    grammar: { schema: grammar.schema as Record<string, unknown>, instructions: grammar.instructions },
  };
}

export interface RouteResult {
  route: Omit<CheckRoute, 'profile'>;
  passed: boolean;
  /** Why it did not pass: the adapter's failure kind and its fixed detail text, never model output. */
  failure: string | null;
  harnessVersion: string | null;
  spend: RouteSpend;
  /** go-v2.55: whether the provider served the route's model (it answered), refused it, or neither is clear. */
  modelAccess: 'available' | 'unavailable' | null;
  /** #179 W8h: an access probe whose own settings the harness or provider refused (`settingRefused`). */
  settingRefused?: true;
  /** #179 W8h: why the access probe's first run, at its own effort, was refused (`checkAccess` ran it again). */
  retriedAfter?: string;
}
/**
 * The API-equivalent spend of one check task. `measured` is false when the usage ledger does not cover every
 * request of it (no report, an unpriced response, accounting that is not complete): `microusd` is then only
 * the part the ledger knows, and the check stops, because a check whose spend cannot be measured must not go on.
 * Measured includes bounded above: requests the harness counted only in its aggregate are priced at the
 * dearest rates of the models that aggregate names (`unattributedBound`), so the figure is never below the
 * spend.
 */
export interface RouteSpend {
  microusd: number;
  measured: boolean;
  /**
   * V1 (CH-119): set when the spend is not measured but every response the ledger saw is priced. The usage has a
   * gap the client cannot bound (a compaction, an attempt without usage); this much was certainly spent: the low
   * token estimate and the searches the adapter saw. `microusd` stays the conservative figure other callers use.
   */
  minimumMicrousd?: number;
}
/**
 * The spend limit of a check (#57 R7f), in micro-USD: `COLDHARVEST_CHECK_LIMIT_USD`, set by whoever runs the
 * check inside a session with a cap (the live gate passes what its session has left). Null when it is not
 * set: a participant's own check has no limit. `invalid` for a value that is not a plain non-negative amount,
 * so that a mistyped limit never becomes no limit.
 */
export function checkLimit(env: NodeJS.ProcessEnv): number | null | 'invalid' {
  const value = env.COLDHARVEST_CHECK_LIMIT_USD;
  if (value === undefined || value === '') return null;
  if (!/^\d{1,6}(\.\d{1,6})?$/.test(value)) return 'invalid';
  return Math.round(Number(value) * 1e6);
}
/**
 * Minimum planning reserve used by verification and source session parts. A capped live check also
 * needs a separate adapter-guaranteed whole-execution bound.
 */
export const routeReserveMicrousd = 500_000;

export function checkSpendBound(
  adapter: Pick<LaunchExecutor, 'checkSpendUpperBound'>,
  provider: string,
  modelId: string
): number | null {
  const bound = adapter.checkSpendUpperBound?.(provider, modelId);
  return typeof bound === 'number' && Number.isSafeInteger(bound) && bound >= 0 ? bound : null;
}

/**
 * #179 W8h: whether a plan-access probe may run under a check's spend limit (`checkLimit`): always without one;
 * under one, only on a route whose adapter guarantees a bound (`checkSpendBound`) within what is left of it. No
 * subscription adapter guarantees one, so under any limit (the live gate runs every command under a zero one) the
 * probe is not run.
 */
export function probeWithinLimit(limit: number | null, bound: number | null, spent: number): boolean {
  return limit === null || (bound !== null && bound <= limit - spent);
}

export function unboundedCheckRoute(provider: string): string {
  const name = provider === 'openai' ? 'Codex CLI' : provider === 'anthropic' ? 'Claude Code' : provider;
  return name + ' has no enforceable API-equivalent spend ceiling across native requests and tool calls';
}
/** What a web search is counted at where the usage report does not price tool calls (as in the S0 record). */
export { searchMicrousd };
/** The spend of one finished execution: the usage report's estimate (upper end) plus its web searches. */
/** Direct-API receipts predate native ledgers and retain their token and tool estimates separately. */
export function archivedApiSpend(outcome: LaunchExecutionOutcome | null): number | null {
  const estimate = outcome?.profile?.estimate;
  if (estimate?.tokenMicrousd == null || estimate.toolMicrousd == null) return null;
  const total = estimate.tokenMicrousd + estimate.toolMicrousd;
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}
export async function executionSpend(directory: string, outcome: LaunchExecutionOutcome | null): Promise<RouteSpend> {
  const report = await readUsageReport(directory);
  // An execution refused before anything was sent (a lapsed login, a capability the harness lacks) writes
  // no usage report because it used nothing: its spend is a measured zero, not an unknown.
  if (!report) return { microusd: 0, measured: outcome?.state === 'rejected_before_execution' };
  // One accounting gap can be bounded: the harness's own aggregate exceeds its identified responses (Claude
  // Code counts its web-search helper requests only there). When that is the report's only gap, the tokens
  // beyond the responses are added at the dearest rates of the models the aggregate names: an upper bound,
  // which a limit can be counted against. Any other gap, or one that cannot be bounded (`unattributedBound`
  // says when), leaves the spend unmeasured.
  const bound =
    report.accounting === 'lower_bound' &&
    report.reasons.length === 1 &&
    report.reasons[0] === aggregateExceedsResponses
      ? await unattributedBound(directory, report.harness)
      : null;
  // The report prices tokens only and says how many web tool calls the ledger saw; the adapter counts the
  // searches it could classify; a bounded aggregate states how many searches the harness itself counted (a
  // helper request can run several behind one tool call). Each search is counted once at the search price,
  // by whichever count is largest, so none is left out.
  const webCalls = Math.max(
    outcome?.profile?.retrieval?.searchCalls ?? 0,
    unpricedWebCalls(report),
    bound?.webSearches ?? 0
  );
  const priced = report.estimateMicrousd?.total.high ?? null;
  const known = Math.ceil(priced ?? 0) + webCalls * searchMicrousd;
  // `lowerBound` is not read: web calls set it too, and those are counted above.
  const measured =
    outcome !== null &&
    (report.accounting === 'complete' || bound !== null) &&
    report.unpricedResponses === 0 &&
    (report.responses === 0 || priced !== null);
  const floor = report.estimateMicrousd?.total.low;
  const minimum =
    !measured &&
    outcome !== null &&
    report.accounting === 'lower_bound' &&
    report.unpricedResponses === 0 &&
    report.responses > 0 &&
    // A repeated response with disagreeing counters is priced at the larger: not an amount known to be spent.
    !report.reasons.includes('conflicting_repeats') &&
    typeof floor === 'number';
  // Only searches certainly billed count toward a minimum: a returned execution's successful ones, as
  // `deliveredEstimate` counts them.
  const retrieval = outcome?.profile?.retrieval;
  const billed =
    outcome?.state === 'returned' && outcome.failure === null && retrieval
      ? (retrieval.searchCalls ?? 0) - Math.min(retrieval.failedSearchCalls ?? 0, retrieval.searchCalls ?? 0)
      : 0;
  return {
    microusd: known + (bound?.microusd ?? 0),
    measured,
    ...(minimum && { minimumMicrousd: Math.ceil(floor) + billed * searchMicrousd }),
  };
}
/**
 * #179 W8h: the start of a harness's standard error, read only for an access probe whose harness exited before it
 * started a session (`effortArgumentRefused`). Empty when there is none.
 */
async function stderrHead(directory: string, outcome: LaunchExecutionOutcome): Promise<string> {
  if (outcome.failure !== 'transport' || outcome.identity.sessionId !== null) return '';
  const handle = await fs.open(path.join(directory, 'stderr.ndjson'), 'r').catch(() => null);
  if (!handle) return '';
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192), 0, 8192, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * #179 W8h: a model access probe (`probeRoute`). When the harness or the provider refused the probe's own settings
 * (`settingRefused`: its low effort), it is run once more at its lane's own effort, which the harness takes for real
 * work; what that run finds stands, and the spend is both runs'. A setting refused again reads as unclear, never as
 * the plan refusing the model.
 */
export async function checkAccess(
  route: CheckRoute,
  executor: LaunchExecutor,
  signal: AbortSignal,
  /** Whether the second run fits what is left of a check limit after the first (`probeWithinLimit`). */
  admitRetry: (first: RouteResult) => boolean = () => true,
  now = new Date()
): Promise<RouteResult> {
  const first = await checkRoute(route, executor, signal, now);
  if (!first.settingRefused || !route.laneEffort || !admitRetry(first)) return first;
  const { laneEffort: effort, ...rest } = route;
  const again = await checkRoute(
    { ...rest, effort, profile: { ...route.profile, model: { ...route.profile.model, effort } } },
    executor,
    signal,
    now
  );
  const spend: RouteSpend = {
    microusd: first.spend.microusd + again.spend.microusd,
    measured: first.spend.measured && again.spend.measured,
  };
  // A certain minimum only where both runs have one: a measured figure may be an upper bound (`unattributedBound`).
  if (first.spend.minimumMicrousd !== undefined && again.spend.minimumMicrousd !== undefined)
    spend.minimumMicrousd = first.spend.minimumMicrousd + again.spend.minimumMicrousd;
  return { ...again, spend, retriedAfter: first.failure ?? 'refused' };
}

/**
 * Runs the check task of one route. Never throws for a failing route: the failure is the result. An interrupt
 * is not a failing route: it is thrown as the signal's reason, whichever way the adapter reported it.
 */
export async function checkRoute(
  route: CheckRoute,
  executor: LaunchExecutor,
  signal: AbortSignal,
  now = new Date()
): Promise<RouteResult> {
  const shown = { provider: route.provider, modelId: route.modelId, effort: route.effort, role: route.role };
  // A task of the check's own: it belongs to no workflow and is never sent to the service. Its identities are
  // the check's own too (a review of nothing: no finding), and the model is shown each one its output has a
  // field for. A critique task names a target version as every such task does, but its output does not.
  const targetVersionId = route.role === 'quick_screen' || route.role === 'scout' ? null : randomUUID();
  const critiqueTarget =
    route.role === 'critique' ? { resultId: randomUUID(), snapshotId: randomUUID(), findingIds: [] } : null;
  const bindings: CheckBindings = critiqueTarget
    ? { resultRevisionId: critiqueTarget.resultId, snapshotId: critiqueTarget.snapshotId }
    : targetVersionId && route.role !== 'novelty_check' && route.role !== 'formalize' && route.role !== 'publish'
      ? { targetVersionId }
      : {};
  // The execution directory once the provider may have been called: a failure before the dispatch spent
  // nothing.
  let dispatched: string | null = null;
  try {
    const profile = checkProfile(route);
    const task = { id: randomUUID(), profile, targetVersionId, critiqueTarget } as unknown as LaunchTask;
    const created = await launchRequest(
      task,
      checkInstructions(route, profile, bindings, now.toISOString().slice(0, 10)),
      randomUUID(),
      { selectedFieldKeys: [], contractRevision: researchContractRevision },
      route.role === 'novelty_check' || route.role === 'formalize' || route.role === 'publish'
        ? { outputRole: route.role }
        : undefined
    );
    // #179: an access probe is offered no retrieval tools and needs no retrieval, as a menu scout allowed none is.
    const request: typeof created = route.access
      ? {
          ...created,
          task: {
            ...created.task,
            model: {
              ...created.task.model,
              capabilities: created.task.model.capabilities.filter((capability) => capability !== 'retrieval'),
            },
            launch: { ...created.task.launch, retrievalAllowance: 0 },
          },
        }
      : created;
    const toolLimit = route.access ? accessProbeLimits(route.profile).toolCalls : checkTaskLimits.toolCalls;
    const prepared = await executor.prepareLaunch(request, signal);
    dispatched = prepared.directory;
    // The check's own stop: the adapter does not stop a go-v2 execution on its tool calls, and a model that
    // keeps calling tools on a task that needs one is spending. It is a failing route, not an interrupt.
    const own = new AbortController();
    let statusSeen = false;
    const outcome = await executor.dispatchLaunch(prepared, AbortSignal.any([signal, own.signal]), async (event) => {
      if (event.kind === 'progress' && event.progress.declaredStatus) statusSeen = true;
      if (event.kind === 'activity' && event.toolCalls > toolLimit) own.abort();
    });
    if (signal.aborted) throw signal.reason;
    const submittedFiles = outcome.research?.output.files;
    const formalizeCheck =
      route.role !== 'formalize' ||
      (Array.isArray(submittedFiles) && submittedFiles.length === 0 && outcome.profile?.computation?.commands === 0);
    const statusChecked = !request.task.launch.context.declaredStatus || statusSeen;
    const returned = (outcome.state === 'returned' && outcome.failure === null) || completedSubmission(outcome);
    const passed = !own.signal.aborted && returned && outcome.research !== null && formalizeCheck && statusChecked;
    return {
      route: shown,
      passed,
      failure: passed
        ? null
        : own.signal.aborted
          ? `check_task_limit: The model made more than ${toolLimit} tool calls on a task that needs one, and the check stopped it.`
          : returned && !statusChecked
            ? 'The public status tool did not return a line.'
            : returned && !formalizeCheck
              ? 'formalize route check must submit an empty file list without running a command'
              : [outcome.failure ?? outcome.state, outcome.detail].filter(Boolean).join(': '),
      harnessVersion: outcome.harnessVersion ?? prepared.adapterVersion ?? null,
      spend: await executionSpend(prepared.directory, outcome),
      modelAccess: own.signal.aborted ? null : probeVerdict(outcome),
      ...(route.access && !own.signal.aborted && settingRefused(outcome, await stderrHead(prepared.directory, outcome))
        ? { settingRefused: true as const }
        : {}),
    };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    const kind = (error as { kind?: unknown }).kind,
      detail = (error as { detail?: unknown }).detail;
    return {
      route: shown,
      passed: false,
      failure:
        typeof kind === 'string'
          ? [kind, typeof detail === 'string' ? detail : null].filter(Boolean).join(': ')
          : 'internal',
      harnessVersion: null,
      modelAccess: null,
      // A dispatch that failed may have called the provider: what the ledger kept of it is counted, and
      // the spend is not measured.
      spend: dispatched ? await executionSpend(dispatched, null) : { microusd: 0, measured: true },
    };
  }
}

/** The last passing check: what it covered, so a later start can say what has changed since. */
export const routeCheckRecordSchema = z.strictObject({
  format: z.literal('route-check-v1'),
  checkedAt: z.iso.datetime(),
  /** The model policy the checked plan was issued under. */
  modelPolicy: z.strictObject({ id: z.string().min(1).max(200), sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
  /** The research contract the check's output schemas came from. */
  contractRevision: z.string().min(1).max(200),
  /** The prompt policies of the plan's subscription profiles (digests, sorted). */
  promptPolicies: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(100),
  /** The harness version each provider's check ran on. */
  harness: z.strictObject({
    openai: z.string().min(1).max(200).optional(),
    anthropic: z.string().min(1).max(200).optional(),
  }),
  routes: z
    .array(
      z.strictObject({
        provider: z.enum(['openai', 'anthropic']),
        modelId: z.string().min(1).max(200),
        effort: z.string().min(1).max(200),
        role: z.enum(checkRoles),
      })
    )
    .max(100),
});
export type RouteCheckRecord = z.infer<typeof routeCheckRecordSchema>;
const storeSchema = z.strictObject({ version: z.literal(1), last: routeCheckRecordSchema.nullable() });
export const routeCheckFile = (configDirectory: string) => path.join(configDirectory, 'route-check.json');
export class RouteCheckStore {
  private readonly store: PrivateStore<z.infer<typeof storeSchema>>;
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
    this.store = new PrivateStore(file, storeSchema, () => ({ version: 1 as const, last: null }));
  }
  async last(): Promise<RouteCheckRecord | null> {
    return (await this.store.read()).last;
  }
  async passed(record: RouteCheckRecord): Promise<void> {
    const write = () =>
      this.store.update((state) => {
        state.last = routeCheckRecordSchema.parse(record);
      });
    try {
      await write();
    } catch (error) {
      // A record that cannot be parsed would refuse every later pass too. It holds nothing but the last
      // pass, which this one replaces: the damaged file is removed and the pass written anew.
      if (!(error instanceof PrivateStoreError) || error.reason !== 'corrupt') throw error;
      await fs.rm(this.file, { force: true });
      await write();
    }
  }
}
/**
 * #143: passing checks of exact publication author routes (provider, model, effort, access mode) under the
 * current contract, one per route. Publication reuses a pass for an hour before preparing the proof, so a
 * dead key, a signed-out harness or an unavailable model stops publish before the proof is prepared.
 */
export const publicationRouteCheckReuseMs = 60 * 60_000;
const publicationRouteSchema = z.strictObject({
  checkedAt: z.iso.datetime(),
  provider: z.enum(['openai', 'anthropic']),
  modelId: z.string().min(1).max(200),
  effort: z.string().min(1).max(200),
  mode: z.enum(['subscription', 'api_key']),
  contractRevision: z.string().min(1).max(200),
});
const publicationRouteStoreSchema = z.strictObject({
  version: z.literal(2),
  passes: z.array(publicationRouteSchema).max(50),
});
export type PublicationCheckedRoute = Omit<z.infer<typeof publicationRouteSchema>, 'checkedAt' | 'contractRevision'>;
const sameRoute = (a: PublicationCheckedRoute, b: PublicationCheckedRoute) =>
  a.provider === b.provider && a.modelId === b.modelId && a.effort === b.effort && a.mode === b.mode;
const fresh = (pass: z.infer<typeof publicationRouteSchema>, now: Date) => {
  const age = now.getTime() - Date.parse(pass.checkedAt);
  return age >= 0 && age < publicationRouteCheckReuseMs && pass.contractRevision === researchContractRevision;
};
export class PublicationRouteCheckStore {
  private readonly store: PrivateStore<z.infer<typeof publicationRouteStoreSchema>>;
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
    this.store = new PrivateStore(file, publicationRouteStoreSchema, () => ({ version: 2 as const, passes: [] }));
  }
  /** Whether this exact route passed within the hour. An unreadable record is no pass. */
  async recent(route: PublicationCheckedRoute, now: Date): Promise<boolean> {
    const passes = await this.store
      .read()
      .then((state) => state.passes)
      .catch(() => []);
    return passes.some((pass) => sameRoute(pass, route) && fresh(pass, now));
  }
  /** Record a pass, keeping the other routes' unexpired passes. A damaged record is replaced. */
  async passed(route: PublicationCheckedRoute, now: Date): Promise<void> {
    const pass = publicationRouteSchema.parse({
      checkedAt: now.toISOString(),
      provider: route.provider,
      modelId: route.modelId,
      effort: route.effort,
      mode: route.mode,
      contractRevision: researchContractRevision,
    });
    const write = () =>
      this.store.update((state) => {
        state.passes = [...state.passes.filter((kept) => !sameRoute(kept, pass) && fresh(kept, now)), pass].slice(-50);
      });
    try {
      await write();
    } catch (error) {
      if (!(error instanceof PrivateStoreError) || error.reason !== 'corrupt') throw error;
      await fs.rm(this.file, { force: true });
      await write();
    }
  }
}

/** The research contract this client's output schemas come from. */
export const checkContractRevision: string = researchContractRevision;
export const verificationRoutePass =
  'Lean formalization route check passed for ' +
  researchContractRevision +
  ' (contract SHA-256 ' +
  CONTRACT_SOURCE.sha256 +
  ').';
/** The prompt policies of a plan's subscription profiles, as the record keeps them. */
export const promptPolicies = (profiles: readonly ExecutionProfile[]): string[] =>
  [
    ...new Set(
      profiles.filter((profile) => profile.model.mode === 'subscription').map((profile) => profile.promptPolicy.sha256)
    ),
  ].sort();
/**
 * What has changed since the last passing check, for the lines a start shows: nothing was ever checked, the
 * model policy, a prompt policy or the research contract (the output schemas) is another, a harness has another
 * version, or the plan uses a route the check did not cover.
 * An empty list means the last check still stands.
 */
export function changedSince(
  last: RouteCheckRecord | null,
  now: {
    modelPolicy: { id: string; sha256: string };
    contractRevision: string;
    promptPolicies: readonly string[];
    harness: Partial<Record<'openai' | 'anthropic', string>>;
    routes: readonly CheckRoute[];
  }
): string[] {
  if (!last) return ['no route check has passed on this machine yet'];
  const changes: string[] = [];
  if (last.modelPolicy.sha256 !== now.modelPolicy.sha256) changes.push('the model policy has changed');
  const checkedPrompts = new Set(last.promptPolicies);
  if (now.promptPolicies.some((digest) => !checkedPrompts.has(digest))) changes.push('a prompt policy has changed');
  if (last.contractRevision !== now.contractRevision)
    changes.push(
      `the research contract is now ${now.contractRevision} (the check ran on ${last.contractRevision}), so the output schemas may differ`
    );
  for (const provider of ['openai', 'anthropic'] as const) {
    const version = now.harness[provider];
    if (version !== undefined && last.harness[provider] !== undefined && last.harness[provider] !== version)
      changes.push(
        `${provider === 'openai' ? 'Codex' : 'Claude Code'} is now ${version} (the check ran on ${last.harness[provider]})`
      );
  }
  const covered = new Set(last.routes.map(routeKey));
  const uncovered = now.routes.filter((route) => !covered.has(routeKey(route)));
  if (uncovered.length)
    changes.push(
      `the plan uses ${uncovered.length === 1 ? 'a route' : 'routes'} the check did not cover (${uncovered
        .map((route) => `${route.provider} ${route.modelId} ${route.effort}`)
        .join(', ')})`
    );
  return changes;
}
