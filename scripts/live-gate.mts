// The live gate (server #57 R7b/R7c/R7e/R7f; server #50 B06L and B09). Source-only operator tool: never run
// by check, test or CI, and never part of the installed package. IT CALLS THE PROVIDERS, through the
// installed Claude Code and Codex logins, on subscription routes only.
//
//   node scripts/live-gate.mts <absolute-gate-directory> --authorize-live-calls <part> [options]
//
// Isolation (R7b): `serve` owns a disposable Mongo container and a disposable database pair, runs the pinned
// server checkout (COLDHARVEST_TEST_SERVER_ROOT) on the client's fixed loopback origin, and publishes the
// staged launch policies only there. Every part runs the client with its state and configuration under the
// gate directory. Spend (R7f): every part is admitted by the session ledger and its spend is read back from
// the usage reports of the executions it made; a part that would pass the cap is refused.
import path from 'node:path';
import { writeNote } from '../src/launch/helpers.ts';
import { unboundedCheckRoute, verificationRoutePass } from '../src/launch/route-check.ts';
import * as fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { withInterrupt } from '../src/interrupt.ts';
import { executionSpend, routeReserveMicrousd } from '../src/launch/route-check.ts';
import type { OnFrozenVerificationStatement } from '../src/launch/verification-command.ts';
import { SubscriptionExecutor, subscriptionCheckSpendUpperBound } from '../src/providers/subscription.ts';
import type { SetupPrompts } from '../src/workflow/setup.ts';
import { gateOpenAIModel, gatePolicy, gateRoutes, requireNoveltyDeliveries, type GatePolicy } from './gate-policy.mts';
import { longHaulDrafts } from './long-haul-plan.mts';
import { longHaulCanary, readLongHaulObservations, finishLongHaulReport } from './long-haul-canary.mts';
import {
  appendResult,
  dollars,
  doneOn,
  evaluateTarget,
  evaluationLines,
  evaluationSetFiles,
  expectationLines,
  evaluationOrder,
  evaluationReport,
  executionDirectories,
  gateCommand,
  gateEnvironment,
  gatePaths,
  GateRefusal,
  harnessPattern,
  killHarnessChildren,
  killRetryCheck,
  missingExecutions,
  partAdmission,
  parallelPartAdmission,
  pipelineCanary,
  finishPipelineReport,
  readEvaluationSet,
  readResults,
  reserveLines,
  requireNoveltySpikeSeed,
  SessionLedger,
  sessionExpiryCheck,
  spendSince,
  partUsage,
  startedRow,
  unacknowledgedStart,
  unboundedScreenReserves,
  type Gate,
  type PartReserve,
  type EvaluationTarget,
} from './live-gate-lib.mts';

/** What a part is assumed to cost when it is admitted (R7f). A part that cost more is found when it ends. */
const reserves = {
  /** A resolver and a screen on a screen route, and one re-screen. */
  evaluationTarget: 400_000,
  /** One resolver execution on a screen route. */
  recovery: 300_000,
  /** One execution on a screen route (a resolver, a screen, a repair): what must fit before each starts. */
  screenExecution: 150_000,
  /** Reserve per concurrent post-solve lane for admission to the CH-40 session. */
  noveltyLane: 2_000_000,
};
/** The fields of the gate's database: where the evaluation set's public problems belong. */
const gateFields = [
  ['mathematics', 'Mathematics'],
  // The website's discipline (#157), which the seed inventory's computer-science rows map to.
  ['computer-science', 'Computer science'],
  ['physics', 'Physics'],
] as const;
/**
 * The gate's seed inventory (#157): one part per labelled-open evaluation problem, as the exporter writes, in its
 * list's discipline (computer science for the computer-science list, otherwise mathematics), citing the public list
 * that records it open. Only what the evaluation set states is filled in: its edition is the set itself (no
 * commit), and there is no description, context, notation, subfield, status evidence or prior work (none searched).
 */
export function gateInventory(
  s: { inventoryContent: (overrides?: object) => any; inventoryPart: (input: object) => unknown },
  set: Awaited<ReturnType<typeof readEvaluationSet>>,
  at: Date
) {
  const base = s.inventoryContent();
  return set.targets
    .filter((target) => target.label === 'open')
    .map((target) => {
      const list = set.openLists[target.open!.list]!;
      const [discipline, key] =
        target.open!.list === 'wp-cs' ? ['Computer science', 'computer-science'] : ['Mathematics', 'mathematics'];
      return s.inventoryPart({
        id: `live-gate:${target.id}#main#a`,
        at,
        content: s.inventoryContent({
          itemId: `live-gate:${target.id}`,
          partLabel: 'main',
          title: target.title,
          description: null,
          statement: { text: target.text, truncated: false },
          context: null,
          notation: null,
          fields: { ...base.fields, original: [discipline], keys: [key], unmapped: [], subfield: null },
          status: {
            ...base.status,
            value: 'open',
            source: `live-gate:${target.id}`,
            sourceStatus: 'open',
            asOf: list.asOf,
            evidence: null,
          },
          sources: [{ source: 'live-gate', record: target.id, url: list.url }],
          edition: {
            sourceKey: 'live-gate',
            snapshotId: `${set.format}@${set.verifiedOn}`,
            commit: null,
            commitDate: null,
            locator: target.id,
            sightingId: `live-gate:${target.id}@${set.verifiedOn}`,
            extractionId: null,
            passId: null,
          },
          priorWork: { state: 'not_searched', entries: [], omitted: 0 },
        }),
      });
    });
}
const origin = { host: '127.0.0.1', port: 3030 };
const usage =
  'Usage: node scripts/live-gate.mts <absolute-gate-directory> --authorize-live-calls <part>\n' +
  '  serve [--cheap | --long-haul | --novelty | --verify | --publish | --openai-model <frontier model>]\n' +
  '        disposable server with the requested policy (--openai-model: the frontier OpenAI model to stage)\n' +
  '  account --default <provider>       log the gate client in; set its default provider (openai|anthropic)\n' +
  '  evaluate --route <provider> --count <n>   run the next n evaluation targets on that screen route\n' +
  '  evaluate --route <provider> --only <id,id>   run exactly these targets again (after a fix)\n' +
  '    --set v1|v2                    the evaluation set (default v1; v2: chosen cases with expectations)\n' +
  '    --owner-approved-unbounded-screens   evaluate on a route with no per-execution spend bound, with the\n' +
  "                                   owner's approval: each target is admitted only with its reserve left\n" +
  '  helper-check                       one synthetic helper on the default frontier subscription, no publication\n' +
  '  route-check --client <path>        run `check` of the packaged client at <path> on every route\n' +
  '    --novelty                      check the packaged post-solve subscription lanes\n' +
  '    --verify                       check the packaged formalize subscription lanes\n' +
  '    --publish                      check the default publication subscription lane\n' +
  '  novelty-spike [CH-96]            requires the selected target (default CH-40) seeded for the gate account in disposable Mongo\n' +
  '  verification-spike               draft and freeze the seeded CH-40 statement\n' +
  '  verification-claim-spike         review the seeded CH-74 and attempt its proof\n' +
  '  pipeline --target <evaluation-id>  cheap go + run through archive completion\n' +
  '  long-haul --target <id> --route <provider>   scripted long-haul on one cheap subscription route\n' +
  '  expiry                             the session-expiry recovery check\n' +
  '  kill                               the kill-and-retry check. Run it last: unknown usage blocks the retry.\n' +
  '  report [--set v1|v2]              the evaluation report and the session ledger (no provider call)\n' +
  '  settle                             end a part that was started and never ended (no provider call)\n' +
  "  remeasure                          read the last part's spend again, when it ended unmeasured\n";

interface Serving {
  pid: number;
  mongoPort: number;
  instance: string;
  policy: GatePolicy;
  helperPrompt?: string;
}
const servingFile = (directory: string) => path.join(directory, 'serve.json');
async function serving(directory: string): Promise<Serving> {
  let value: Serving;
  try {
    value = JSON.parse(await fs.readFile(servingFile(directory), 'utf8')) as Serving;
    process.kill(value.pid, 0);
  } catch {
    throw new GateRefusal('The gate server is not running: start `serve` first, and leave it running.');
  }
  return value;
}
/** The pinned server checkout's modules. The helper refuses any checkout but the clean pinned commit. */
async function server() {
  process.env.COLDHARVEST_TEST_SUITE = 'launch';
  const { launchServer } = await import('../test/helpers/coupled-server.mts');
  return launchServer();
}

async function serve(directory: string, signal: AbortSignal, args: readonly string[]): Promise<number> {
  const { rest, model: openaiModel } = gateOpenAIModel(args);
  const policy = gatePolicy(rest);
  const models = gateRoutes(policy, openaiModel);
  // A gate directory has one server. One that is running there is left exactly as it is: nothing of it is
  // rewritten or removed by a second start.
  const running = await serving(directory).catch(() => null);
  if (running) throw new GateRefusal(`A gate server is already running in this directory (process ${running.pid}).`);
  const s = await server();
  const { createSharedMongo, removeSharedMongo } = await import('../test/helpers/coupled-mongo.mts');
  // A directory of this run's own for the container's record: `serve` can be started again in a gate
  // directory, whose ledger and results outlive one server.
  const mongoDirectory = await fs.mkdtemp(path.join(directory, 'mongo-'));
  const mongo = await createSharedMongo(mongoDirectory, signal);
  let client: { close(): Promise<void> } | undefined, app: { close(): Promise<void> } | undefined;
  // Only what this start wrote is removed when it ends.
  let announced = false;
  try {
    const instance = randomBytes(6).toString('hex');
    const target = s.launchTarget(mongo.port, instance);
    // R7b: a database pair of this gate's own, by the server's own test naming. Nothing else is ever opened.
    if (!/^coldharvest_test_[a-f0-9]{12}$/.test(target.research) || !/_test_[a-f0-9]{12}$/.test(target.secrets))
      throw new GateRefusal('The server did not name a disposable database pair.');
    const connection = s.launchClient(target);
    client = connection;
    const store = s.openLaunchStore(connection, target, { now: () => new Date() });
    await s.applyLaunchMigrations(connection, target);
    const fixtures = s.launchFixtures();
    const routes = models.map(({ provider, mode }) => ({ provider, mode }));
    const owner = await s.launchTransaction(store, async (tx: unknown) => {
      // Real fields, not the fixture's synthetic one: a resolver assigns its candidate one of the fields it
      // is shown, and a real model has to find one that fits a real problem.
      // Server migration 0049 registers the catalog's disciplines, these among them; only a missing one is added.
      for (const [key, label] of gateFields) {
        if (await s.launchCollection(store, 'fields').findOne({ key }, { session: tx })) continue;
        await s.insertLaunch(
          store,
          'fields',
          {
            ...fixtures.fields,
            _id: randomUUID(),
            key,
            label,
            aliases: [],
            lookupKeys: [...new Set([key, label].map((value) => value.normalize('NFKC').trim().toLowerCase()))].sort(),
          },
          tx
        );
      }
      return s.insertLaunch(
        store,
        'participants',
        // go-v2.31: the evaluation and recovery parts start `target` attempts, which only an admin may start.
        {
          ...fixtures.participants,
          roles: ['participant', 'admin'],
          providers: routes,
          defaultProvider: routes[0]!.provider,
        },
        tx
      );
    });
    // #157: a GO ranks only the seed inventory. The gate's inventory holds the evaluation set's labelled-open public
    // problems, so a route check and the pipeline canary reach a scout that ranks real questions.
    await s.launchCollection(store, 'inventory').insertMany(gateInventory(s, await readEvaluationSet(), new Date()));
    const staged = s.stageLaunchPolicyDrafts(
      models.map((model) => ({
        model: { ...model, capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'] },
        thinking: 'provider_default',
        computation: s.defaultLaunchComputation(),
      })),
      policy === 'frontier' ? 'live-gate' : `live-gate-${policy}`,
      {
        helpers: policy === 'frontier',
        noveltyCheck: policy === 'novelty',
        formalize: policy === 'verification',
        publish: policy === 'publication',
      }
    );
    const drafts = policy === 'long-haul' ? longHaulDrafts(staged) : staged;
    await s.launchTransaction(store, async (tx: unknown) => {
      const policies = await s.publishLaunchPolicyDrafts(store, drafts, tx, owner._id);
      const now = new Date();
      await s.insertLaunch(
        store,
        'policy_selectors',
        {
          ...s.documentBase(now),
          key: 'launch',
          revision: 1,
          policyIds: policies.map((policy: { _id: string }) => policy._id),
          updatedAt: now,
        },
        tx
      );
    });
    const secret = path.join(directory, 'session-secret');
    await fs.rm(secret, { force: true });
    await fs.writeFile(secret, randomBytes(32), { mode: 0o600, flag: 'wx' });
    const settings = {
      ...s.readConfig({
        NODE_ENV: 'test',
        CH_TEST_INSTANCE: instance,
        CH_PORT: String(origin.port),
        CH_MONGO_PORT: String(mongo.port),
      }),
      developmentIdentity: { participantId: owner._id, adminScout: false, secretFile: secret },
    };
    const listening = s.createApp(settings, { store, async probe() {}, async close() {} }, false);
    app = listening;
    try {
      await listening.listen(origin);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE')
        throw new GateRefusal(
          `Something already listens on ${origin.host}:${origin.port}, the client's fixed origin. It is not this gate's and was not touched; the gate cannot run beside it.`
        );
      throw error;
    }
    const value: Serving = { pid: process.pid, mongoPort: mongo.port, instance, policy };
    if (policy === 'frontier' && openaiModel === gateRoutes('frontier')[0]!.modelId)
      value.helperPrompt = staged.find(
        (draft: { key: string }) => draft.key === 'live-gate:helper'
      )?.content.instructions;
    await fs.writeFile(servingFile(directory), JSON.stringify(value), { mode: 0o600 });
    announced = true;
    process.stdout.write(
      `Gate server ready on ${origin.host}:${origin.port} (a new, empty database: run the account part before any other): databases ${target.research} and ${target.secrets} in container ${mongo.container}; ${policy} policy, approved source routes ${models.map((r) => `${r.provider} ${r.modelId} ${r.effort}`).join(', ')}. Interrupt to stop and remove them.\n`
    );
    // An interrupt that arrived while the server was being set up has already fired: it is not replayed.
    if (!signal.aborted)
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    return 0;
  } finally {
    if (announced) await fs.rm(servingFile(directory), { force: true });
    await app?.close().catch(() => {});
    await client?.close().catch(() => {});
    await removeSharedMongo(mongo);
    await fs.rm(mongoDirectory, { recursive: true, force: true });
    process.stdout.write(
      announced
        ? 'Gate server stopped; its container and volume are removed.\n'
        : 'The gate server did not start; the container and volume made for it are removed.\n'
    );
  }
}

async function gateOf(directory: string, signal: AbortSignal, expected: GatePolicy | null = 'frontier'): Promise<Gate> {
  const running = await serving(directory);
  // A cheap receipt must never consume or stand in for a frontier evaluation/check.
  if (
    !['frontier', 'cheap', 'long-haul', 'novelty', 'verification', 'publication'].includes(running.policy) ||
    (expected !== null && running.policy !== expected)
  )
    throw new GateRefusal(
      `This part requires ${expected ?? 'a known'} gate policy; stop and restart serve with the matching profile.`
    );
  const env = gateEnvironment(directory, process.env);
  return {
    directory,
    env,
    executor: (_task, root, verificationSources, verificationToolchain, stagedResultFiles) =>
      new SubscriptionExecutor({
        root,
        env,
        ...(verificationSources && { verificationSources }),
        ...(verificationToolchain && { verificationToolchain }),
        ...(stagedResultFiles?.length && { stagedResultFiles }),
      }),
    options: {},
    signal,
  };
}
/**
 * One part under the session ledger: admitted or refused, run, and its spend read back from the execution
 * directories it made. The directories that existed before it are in its ledger record from the step that
 * admits it, so that a part whose process died can still be settled. While it runs,
 * every execution is admitted in its turn (`partAdmission`): none starts once an earlier one of the part
 * could not be measured, or once the part has spent what the session had left.
 */
type SettledLedger = Awaited<ReturnType<SessionLedger['end']>>;
async function part<T>(
  gate: Gate,
  name: string,
  reserveMicrousd: number | PartReserve,
  work: (gate: Gate, roomMicrousd: number, before: ReadonlySet<string>) => Promise<T>,
  parallelReserveMicrousd?: number,
  executionReserveMicrousd = reserves.screenExecution
): Promise<{ result: T; ledger: SettledLedger }> {
  const paths = gatePaths(gate.directory);
  const ledger = new SessionLedger(paths.ledger);
  // One step under the ledger's lock admits the part, lists and records the directories that existed before
  // it and this process, and reads what the session has left: the room every execution of the part is held
  // to.
  const room = await ledger.begin(name, reserveMicrousd, () => executionDirectories(paths.state));
  const open = (await ledger.open())!;
  const before = open.before;
  let result: T;
  let settled: SettledLedger;
  try {
    result = await work(
      {
        ...gate,
        ...(parallelReserveMicrousd === undefined && {
          admit: partAdmission(paths.state, new Set(before), room, executionReserveMicrousd),
        }),
        reservations: parallelPartAdmission(
          paths.state,
          new Set(before),
          room,
          parallelReserveMicrousd ?? executionReserveMicrousd
        ),
      },
      room,
      new Set(before)
    );
  } finally {
    const { spend, made } = await partUsage(paths.state, new Set(before));
    settled = await ledger.end(open, spend, made);
    process.stdout.write(
      `${name}: ${spend.measured ? 'about' : 'at least'} $${(spend.microusd / 1e6).toFixed(2)} API-equivalent${spend.measured ? '' : ' (not measured: the session stops here)'}.\n`
    );
  }
  return { result, ledger: settled };
}
const option = (args: readonly string[], name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? (args[at + 1] ?? null) : null;
};
const provider = (value: string | null): 'openai' | 'anthropic' => {
  if (value !== 'openai' && value !== 'anthropic') throw new GateRefusal('Name the provider: openai or anthropic.');
  return value;
};

const setupFor = (chosen: 'openai' | 'anthropic'): SetupPrompts => ({
  notice: async () => {},
  consent: async () => true,
  mode: async () => 'subscription',
  defaultProvider: async () => chosen,
  key: async () => null,
  acknowledgeByok: async () => true,
  solverSeed: async () => false,
});
async function account(gate: Gate, args: readonly string[]): Promise<number> {
  const setup = setupFor(provider(option(args, '--default')));
  // Neither command calls a provider: the gate runs both under a zero check limit (`gateCommandEnvironment`), so setup
  // does not run its plan-access probe for a Claude subscription (go-v2.55): no subscription route can be bound.
  const login = await gateCommand(gate, { kind: 'login' }, { setup });
  const done = await gateCommand(gate, { kind: 'setup' }, { setup });
  process.stdout.write(login.output + done.output);
  return login.code || done.code;
}
/** `--set v1` (the default) or `--set v2`: which evaluation set a command reads. */
export const evaluationSetOf = async (args: readonly string[]) => {
  // `--set=v2` or a second `--set` would otherwise leave the default chosen, and paid targets of the wrong set run.
  const given = args.filter((arg) => arg.startsWith('--set'));
  if (given.some((arg) => arg !== '--set') || given.length > 1)
    throw new GateRefusal('Give --set once, as `--set v1` or `--set v2`.');
  const named = given.length ? option(args, '--set') : 'v1';
  if (named !== 'v1' && named !== 'v2') throw new GateRefusal('Give --set once, as `--set v1` or `--set v2`.');
  return readEvaluationSet(evaluationSetFiles[named]);
};
async function evaluate(gate: Gate, args: readonly string[]): Promise<number> {
  if (
    args.some(
      (arg) => arg.startsWith('--owner-approved-unbounded-screens') && arg !== '--owner-approved-unbounded-screens'
    )
  )
    throw new GateRefusal('Give --owner-approved-unbounded-screens as it is, with no value.');
  const route = provider(option(args, '--route'));
  const count = Number(option(args, '--count') ?? (args.includes('--only') ? 1 : NaN));
  if (!Number.isInteger(count) || count < 1 || count > 100) throw new GateRefusal('Give --count as 1 to 100.');
  // The owner's approval to evaluate on a route that guarantees no spend bound per execution (2026-12-17): each
  // target is admitted only with its reserve left under the cap (`unboundedScreenReserves`).
  const unbounded = args.includes('--owner-approved-unbounded-screens');
  const paths = gatePaths(gate.directory);
  const set = await evaluationSetOf(args);
  const results = await readResults(paths.results);
  // `--only a,b` runs exactly those targets, whether or not they ran before: for a rerun after a fix. The
  // report reads a target's latest result on a route, so a rerun replaces what it shows.
  const only = args.includes('--only') ? (option(args, '--only') ?? '').split(',').filter(Boolean) : null;
  // `--only` with no target named runs nothing: it never falls back to the next target in order.
  if (only && (!only.length || only.some((id) => id.startsWith('--'))))
    throw new GateRefusal('Give --only as a comma-separated list of target ids.');
  const retired = only?.filter((id) => set.retired?.some((target) => target.id === id)) ?? [];
  if (retired.length) throw new GateRefusal(`Retired from the evaluation set: ${retired.join(', ')}.`);
  const unknown = only?.filter((id) => !set.targets.some((target) => target.id === id)) ?? [];
  if (unknown.length) throw new GateRefusal(`Not targets of the evaluation set: ${unknown.join(', ')}.`);
  const next = only
    ? evaluationOrder(set).filter((target) => only.includes(target.id))
    : evaluationOrder(set)
        .filter((target) => !doneOn(results, route).has(target.id))
        .slice(0, count);
  if (!next.length) process.stdout.write(`Every target of the set has run on ${route}.\n`);
  // An evaluation start is durable and suppresses this target on later runs.
  if (next.length && subscriptionCheckSpendUpperBound(route) === null && !unbounded)
    throw new GateRefusal(unboundedCheckRoute(route));
  for (const target of next) {
    // Under the override, a target's reserves are read from this session's measured targets in the same locked step
    // that admits it, so a part that ended a moment before is counted in both.
    let assumed: ReturnType<typeof unboundedScreenReserves> | null = null;
    // Each target is its own part: the ledger refuses the first one the cap has no room for.
    const { result } = await part(
      gate,
      `evaluate:${route}:${target.id}`,
      unbounded
        ? (parts) => (assumed = unboundedScreenReserves(parts, route)).targetMicrousd
        : reserves.evaluationTarget,
      async (ledgered) => {
        const taken = assumed as ReturnType<typeof unboundedScreenReserves> | null;
        if (taken)
          process.stdout.write(
            `${target.id}: admitted with ${dollars(taken.targetMicrousd)} left under the cap, each execution with ${dollars(taken.executionMicrousd)} (the worst target on ${route} so far spent ${dollars(taken.worstMicrousd)}). A running screen cannot be stopped at an amount: the session can pass its cap by what this target spends beyond that.\n`
          );
        const admitted = taken
          ? { ...ledgered, unboundedScreens: { executionReserveMicrousd: taken.executionMicrousd } }
          : ledgered;
        // The screen route is the account's default provider's. It is set to the route asked for inside
        // the part, once the ledger has admitted it: a command the ledger refuses changes nothing, and no
        // other part can change it while this one runs. This calls no provider.
        const chosen = await gateCommand(admitted, { kind: 'setup' }, { setup: setupFor(route) });
        if (chosen.code !== 0) throw new GateRefusal(`The account's default provider could not be set to ${route}.`);
        // The target is on record before anything is spent on it, and its result before the part ends: a
        // command that dies in between leaves a target that is known to have started, and is not paid for
        // twice.
        await appendResult(paths.results, startedRow(target.id, route));
        const outcome = await evaluateTarget(admitted, target, route);
        await appendResult(paths.results, outcome);
        // A screen that ran on another route is evidence about that route, recorded there; on the route
        // asked for the target has not started.
        if (outcome.route !== route)
          await appendResult(paths.results, {
            ...startedRow(target.id, route),
            end: 'not_started',
            detail: `its screen ran on ${outcome.route}`,
          });
        return outcome;
      }
    );
    process.stdout.write(
      `${target.id} (${target.label}) on ${result.route}: ${result.end}${result.screens.map((screen) => `, ${screen.provider} ${screen.verdict ?? 'no accepted output'}${screen.knownResult ? ' (known result)' : ''}`).join('')}${result.detail ? ` (${result.detail})` : ''}\n`
    );
    if (result.route !== route)
      throw new GateRefusal(
        `The screen of ${target.id} ran on ${result.route}, not on ${route}. Nothing further was started.`
      );
    if (result.detail?.includes(unacknowledgedStart))
      throw new GateRefusal(
        `The start for ${target.id} was sent and not acknowledged, and the service could not be asked whether it took effect: it may hold an attempt this client cannot close. Stop \`serve\`, start it again (a new database), run \`account\`, and continue; this target is recorded and will not run again.`
      );
    // The target is recorded; an interrupt that arrived while it ran ends the command now.
    gate.signal.throwIfAborted();
  }
  return 0;
}
const routeCheckPolicies = { '--novelty': 'novelty', '--verify': 'verification', '--publish': 'publication' } as const;
export function routeCheckOptions(args: readonly string[]) {
  const client = option(args, '--client');
  if (!client || !path.isAbsolute(client) || args.filter((arg) => arg === '--client').length !== 1)
    throw new GateRefusal('Give --client once, as the absolute path of the packaged client.');
  const selector = args.filter(
    (_, index) => index !== args.indexOf('--client') && index !== args.indexOf('--client') + 1
  );
  const flag = selector[0] as keyof typeof routeCheckPolicies | undefined;
  if (selector.length > 1 || (flag !== undefined && !Object.hasOwn(routeCheckPolicies, flag)))
    throw new GateRefusal('Select at most one of --novelty, --verify or --publish.');
  return { client, flag, policy: flag ? routeCheckPolicies[flag] : 'frontier' } as const;
}
async function helperCheck(directory: string, signal: AbortSignal) {
  const route = gateRoutes('frontier')[0]!;
  const bound = subscriptionCheckSpendUpperBound(route.provider);
  if (bound === null) throw new GateRefusal(unboundedCheckRoute(route.provider));
  const gate = await gateOf(directory, signal);
  const instructions = (await serving(directory)).helperPrompt;
  if (!instructions) throw new GateRefusal('Start the default frontier gate with its helper policy.');
  const { ledger } = await part(
    gate,
    'helper-check',
    bound,
    async (admitted) => {
      const refusal = await admitted.admit!(bound);
      if (refusal) throw new GateRefusal(refusal);
      const runs = [
        {
          runNumber: 1,
          reason: null,
          results: [],
          approaches: [
            { kind: 'counterexample', statement: 'All primes are odd.', explanation: 'Two is an even prime.' },
          ],
        },
      ];
      const executor = new SubscriptionExecutor({
        root: path.join(gatePaths(directory).state, 'helper-check'),
        env: gate.env,
      });
      const { lessons } = await writeNote(
        executor,
        {
          protocol: 'go-v2',
          model: route.modelId,
          provider: route.provider,
          effort: route.effort,
          previous: null,
          instructions,
          snapshot: 'a'.repeat(64),
          next: null,
          runs,
        },
        'mathematics.number-theory',
        runs,
        signal
      );
      if (!lessons.length || lessons.some((x) => x.runNumbers.some((n) => n !== 1)))
        throw new GateRefusal('Expected a helper citing only the synthetic counterexample.');
    },
    undefined,
    bound
  );
  requireMeasuredPart(ledger, 'helper-check', 1);
  return 0;
}
async function routeCheck(gate: Gate): Promise<number> {
  await new SessionLedger(gatePaths(gate.directory).ledger).remaining();
  throw new GateRefusal(
    'The packaged route check cannot run under this session cap. Codex CLI and Claude Code have no enforceable API-equivalent ceiling across native requests and tool calls.'
  );
}
export async function runNoveltySpike(gate: Gate, target: 'CH-40' | 'CH-96' = 'CH-40'): Promise<number> {
  await requireNoveltySpikeSeed(gate, target);
  const partName = 'novelty-' + target;
  const { result, ledger } = await part(
    gate,
    partName,
    2 * reserves.noveltyLane,
    async (admitted) => {
      const captured: Parameters<typeof requireNoveltyDeliveries>[0][] = [];
      const run = await gateCommand(
        { ...admitted, options: { ...admitted.options, onNoveltyCheck: (check) => void captured.push(check) } },
        { kind: 'novelty', selector: target, yes: true },
        { roles: new Set(['novelty']) }
      );
      process.stdout.write(run.output);
      if (run.stopped) throw new GateRefusal(run.stopped);
      if (run.code === 0) requireNoveltyDeliveries(captured.at(-1), target);
      return run.code;
    },
    reserves.noveltyLane
  );
  // The two initial lanes can each have additional, independently priced repair executions.
  if (result === 0) requireMeasuredPart(ledger, partName, 2, true);
  return result;
}
// end() returns this part’s committed ledger snapshot while holding its lock.
function requireMeasuredPart(ledger: SettledLedger, partName: string, executions: number, allowRepairs = false) {
  const latest = ledger.parts.at(-1);
  if (
    !latest ||
    latest.name !== partName ||
    !latest.measured ||
    (allowRepairs ? (latest.made?.length ?? 0) < executions : latest.made?.length !== executions)
  )
    throw new GateRefusal(`The ${partName} gate needs ${executions} subscription receipts with measured spend.`);
  const total = ledger.parts.reduce((sum, entry) => sum + (entry.spendMicrousd ?? 0), 0);
  if (total > 10_000_000) throw new GateRefusal('The measured session spend exceeded its authorized cap.');
  return latest;
}
const verificationRouteReceipt = (directory: string, index: number) =>
  path.join(directory, 'verification-route-' + index + '.passed');
function verificationAttestation(part: SettledLedger['parts'][number]) {
  return (
    JSON.stringify({
      contract: verificationRoutePass,
      startedAt: part.startedAt,
      endedAt: part.endedAt,
      made: part.made,
    }) + '\n'
  );
}
export async function recordVerificationRoute(directory: string, ledger: SettledLedger) {
  const part = requireMeasuredPart(ledger, 'verification-route-check', 2);
  await fs.writeFile(verificationRouteReceipt(directory, ledger.parts.length - 1), verificationAttestation(part), {
    mode: 0o600,
    flag: 'wx',
  });
}
async function requireVerificationRoute(directory: string, parts: SettledLedger['parts']) {
  const index = parts.findLastIndex(({ name }) => name === 'verification-route-check');
  const route = parts[index];
  if (
    !route?.endedAt ||
    !route.measured ||
    route.made?.length !== 2 ||
    (await fs.readFile(verificationRouteReceipt(directory, index), 'utf8').catch(() => '')) !==
      verificationAttestation(route)
  )
    throw new GateRefusal(
      'The packaged formalize route check must pass in this session before the verification spike.'
    );
}

export function checkVerificationSpikeHistory(parts: Awaited<ReturnType<SessionLedger['read']>>['parts']) {
  if (
    parts.some(
      (part) =>
        part.name === 'verification-CH-40' &&
        (!part.endedAt || !part.measured || part.spendMicrousd !== 0 || part.made?.length !== 0)
    )
  ) {
    throw new GateRefusal(
      'An earlier CH-40 statement spike has a native execution or uncertain accounting in this session.'
    );
  }
}

export function requireClaimSpikeProof(user: string, attemptId: string) {
  // The prepared computation request appends a capabilities section after the JSON line.
  const section = /^Current date: [^\n]+\n\nTask input \(JSON\):\n([^\n]+)(?:\n|$)/u.exec(user);
  if (!section) throw new GateRefusal('The prepared proof has no verification task input.');
  const input = JSON.parse(section[1]!);
  const scope = input.approved?.statement?.scope;
  if (
    input.phase !== 'proof' ||
    input.context?.attempt?.attemptId !== attemptId ||
    input.approved?.review?.verdict !== 'matches_scoped' ||
    !scope?.omissions.length ||
    scope.hypotheses.length !== 1 ||
    !scope.hypotheses.every(
      (item: { theorem: string; paper: string; url: string }) =>
        /(?<![\p{L}\p{N}.])3\.14(?![\p{L}\p{N}]|\.\d)/u.test(item.theorem) &&
        (/1104\.5689/u.test(item.url) || /przezdziecki/iu.test(item.paper.normalize('NFD').replace(/\p{M}/gu, '')))
    )
  )
    throw new GateRefusal(
      'CH-74 requires approved omissions and the direct SWVP claim conditional only on Przeździecki, Theorem 3.14.'
    );
}

// A previously prepared directory belongs to an earlier ledger part. Its spend
// cannot be charged here. Recovery can read its receipts without dispatching it.
export function claimSpikeBudget(room: number, before: ReadonlySet<string>, admission: NonNullable<Gate['admit']>) {
  return {
    remainingMicrousd: room,
    async admit(reserve: number, preparedDirectory: string) {
      if (before.has(preparedDirectory))
        throw new GateRefusal(
          'This preparation predates the current session part and cannot be dispatched by the CH-74 gate.'
        );
      const refusal = await admission(reserve);
      if (refusal) throw new GateRefusal(refusal);
    },
  };
}

// The first completed proof execution supplies the issue's real attempt.
async function runVerificationClaimSpike(gate: Gate): Promise<number> {
  const paths = gatePaths(gate.directory);
  const ledger = new SessionLedger(paths.ledger);
  await requireVerificationRoute(gate.directory, (await ledger.read()).parts);
  const seed = await requireNoveltySpikeSeed(gate, 'CH-74');
  const { result, ledger: settled } = await part(
    gate,
    'verification-CH-74',
    routeReserveMicrousd,
    async (admitted, room, before) => {
      let proofEnded = false;
      let attempted = false;
      const run = await gateCommand(
        {
          ...admitted,
          admit: async () =>
            proofEnded ? 'the first CH-74 proof attempt has ended' : ((await admitted.admit?.()) ?? null),
          options: {
            ...admitted.options,
            verificationSessionBudget: {
              ...claimSpikeBudget(room, before, admitted.admit!),
              checkRequest(request) {
                if (request.task.model.mode !== 'subscription')
                  throw new GateRefusal('The CH-74 check requires subscription routes.');
                if (request.task.launch.outputRole === 'formalize')
                  requireClaimSpikeProof(request.user, seed.attemptId);
              },
            },
          },
        },
        { kind: 'verify', selector: seed.attemptId, yes: true },
        {
          wrap: (executor) => ({
            ...executor,
            async dispatchLaunch(prepared, signal, events) {
              if (prepared.request.task.launch.outputRole !== 'formalize')
                return executor.dispatchLaunch(prepared, signal, events);
              const outcome = await executor.dispatchLaunch(prepared, signal, events);
              proofEnded = true;
              const spend = await executionSpend(prepared.directory, outcome);
              attempted = outcome.state !== 'rejected_before_execution' && spend.measured && spend.microusd > 0;
              return outcome;
            },
          }),
        }
      );
      process.stdout.write(run.output);
      if (!attempted) throw new GateRefusal(run.stopped ?? 'CH-74 did not reach its reviewed proof attempt.');
      return 0;
    },
    undefined,
    1_000_000
  );
  const last = settled.parts.at(-1);
  if (!last?.measured || SessionLedger.spent(settled.parts) > settled.capMicrousd)
    throw new GateRefusal('The shared session could not settle within its cap.');
  return result;
}

export async function runVerificationSpike(gate: Gate): Promise<number> {
  const ledger = await new SessionLedger(gatePaths(gate.directory).ledger).read();
  await requireVerificationRoute(gate.directory, ledger.parts);
  const seed = await requireNoveltySpikeSeed(gate);
  const partName = 'verification-CH-40';
  const { result, ledger: settled } = await part(
    gate,
    partName,
    routeReserveMicrousd,
    async (admitted) => {
      // Admission has atomically opened the final part. Inspect all earlier parts
      // here so two callers cannot pass a stale pre-admission ledger check.
      const opened = await new SessionLedger(gatePaths(gate.directory).ledger).read();
      const previous = opened.parts.slice(0, -1);
      await requireVerificationRoute(gate.directory, previous);
      checkVerificationSpikeHistory(previous);
      const captured: Parameters<OnFrozenVerificationStatement>[] = [];
      const run = await gateCommand(
        {
          ...admitted,
          options: {
            ...admitted.options,
            verificationStatementSpike: true,
            onVerificationStatementFrozen: (...values) => void captured.push(values),
          },
        },
        { kind: 'verify', selector: seed.attemptId, yes: true },
        { roles: new Set(['solve_preparation']), outputRole: 'verify_statement' }
      );
      process.stdout.write(run.output);
      if (run.stopped) throw new GateRefusal(run.stopped);
      if (run.code !== 0) return run.code;
      const [checkpoint, context] = captured[0] ?? [];
      if (
        captured.length !== 1 ||
        !checkpoint?.statementExecution ||
        context?.attempt.attemptId !== seed.attemptId ||
        context.claim.resultRevisionId !== seed.eligibleResultId ||
        checkpoint.estimate !== null ||
        checkpoint.statementExecution.route.mode !== 'subscription' ||
        checkpoint.statementExecution.spendMicrousd === null
      )
        throw new GateRefusal(
          'The CH-40 verification spike needs one measured statement draft with its frozen type and no model forecast.'
        );
      process.stdout.write(
        JSON.stringify({
          attemptId: seed.attemptId,
          resultRevisionId: seed.eligibleResultId,
          estimate: checkpoint.estimate,
          statement: checkpoint.statementExecution,
          typeSha256: checkpoint.frozen.typeSha256,
          typeRepresentationSha256: checkpoint.frozen.typeRepresentationSha256,
        }) + '\n'
      );
      return run.code;
    },
    undefined,
    routeReserveMicrousd
  );
  if (result === 0) requireMeasuredPart(settled, partName, 1);
  return result;
}
async function recovery(gate: Gate, kind: 'expiry' | 'kill', args: readonly string[]): Promise<number> {
  const set = await readEvaluationSet();
  // A resolved target: its resolver output is all that either check needs.
  const target = set.targets.find((value) => value.label === 'resolved')!;
  if (kind === 'kill' && args.includes('--owner-approved-unmeasured-kill'))
    throw new GateRefusal('Unknown usage blocks further admission in a capped session, including a kill retry.');
  const { result } = await part(gate, kind, reserves.recovery * (kind === 'kill' ? 2 : 1), async (admitted) => {
    if (kind === 'kill')
      return killRetryCheck(admitted, target, () => killHarnessChildren(harnessPattern, gate.signal));
    const s = await server();
    const { mongoPort, instance } = await serving(gate.directory);
    const connection = s.launchClient(s.launchTarget(mongoPort, instance));
    try {
      const store = s.openLaunchStore(connection, s.launchTarget(mongoPort, instance), { now: () => new Date() });
      return await sessionExpiryCheck(admitted, target, async () => {
        // The same update the coupled suite uses: every session of the disposable database ends now.
        await s
          .launchCollection(store, 'sessions')
          .updateMany({}, [{ $set: { validUntil: { $add: ['$lastUsedAt', 1] } } }]);
      });
    } finally {
      await connection.close();
    }
  });
  for (const fact of result.facts) process.stdout.write(`  ${fact}\n`);
  process.stdout.write(`${kind}: ${result.passed ? 'passed' : 'DID NOT PASS'}.\n`);
  return result.passed ? 0 : 1;
}
async function pipeline(gate: Gate, args: readonly string[]): Promise<number> {
  if (args.length !== 2 || args[0] !== '--target') throw new GateRefusal('Use pipeline --target <evaluation-id>.');
  const set = await readEvaluationSet();
  const target = set.targets.find((value) => value.id === args[1] && value.label === 'open');
  if (!target) throw new GateRefusal('Choose a labelled-open target from the evaluation set.');
  const { result } = await part(
    gate,
    'pipeline',
    2_000_000,
    async (admitted, room) => {
      const before = new Set(await executionDirectories(gatePaths(gate.directory).state));
      const raw = await pipelineCanary(admitted, target);
      let result = finishPipelineReport(raw, { microusd: 0, measured: false }, room);
      try {
        result = finishPipelineReport(raw, await spendSince(gatePaths(gate.directory).state, before), room);
      } catch {
        result.error ??= 'spend measurement failed';
      }
      const file = path.join(gate.directory, `pipeline-${randomUUID()}.json`);
      await fs.writeFile(file, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      process.stdout.write(`Pipeline ${result.passed ? 'passed' : `failed at ${result.failedAt}`}; report ${file}.\n`);
      if ([result.go, result.run].some((step) => step?.startReconciliation === 'unknown'))
        process.stdout.write(
          'The start outcome remains unknown; stop/restart the disposable gate server before another attempt.\n'
        );
      return result.passed ? 0 : 1;
    },
    1_000_000
  );
  return result;
}

/** The ledger-wrapped part is shared by the CLI and its bounded synthetic rehearsal. */
export async function runLongHaulPart(
  gate: Gate,
  target: EvaluationTarget,
  route: 'openai' | 'anthropic',
  read: Parameters<typeof longHaulCanary>[3]
): Promise<number> {
  const { result } = await part(
    gate,
    `long-haul:${route}:${target.id}`,
    // $3 solve estimate plus $1 for resolver/screens, preparation and finalization.
    4_000_000,
    async (admitted, room) => {
      const before = new Set(await executionDirectories(gatePaths(gate.directory).state));
      const chosen = await gateCommand(
        admitted,
        { kind: 'setup' },
        { setup: { ...setupFor(route), mode: async (p) => (p === route ? 'subscription' : 'disabled') } }
      );
      if (chosen.code !== 0)
        throw new GateRefusal('The isolated account could not select the single subscription route.');
      const raw = await longHaulCanary(admitted, target, route, read);
      let result = finishLongHaulReport(raw, { microusd: 0, measured: false }, room);
      try {
        result = finishLongHaulReport(raw, await spendSince(gatePaths(gate.directory).state, before), room);
      } catch {
        result.error ??= 'spend measurement failed';
      }
      const file = path.join(gate.directory, `long-haul-${randomUUID()}.json`);
      await fs.writeFile(file, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      process.stdout.write(`Long-haul ${result.passed ? 'passed' : `failed at ${result.failedAt}`}; report ${file}.\n`);
      if (result.run?.startReconciliation === 'unknown' || result.evaluation?.detail?.includes(unacknowledgedStart))
        process.stdout.write(
          'The start outcome remains unknown; stop/restart the disposable gate server before another attempt.\n'
        );
      return result.passed ? 0 : 1;
    },
    3_000_000
  );
  return result;
}
async function longHaul(gate: Gate, args: readonly string[]): Promise<number> {
  if (
    args.length !== 4 ||
    args.filter((arg) => arg === '--route').length !== 1 ||
    args.filter((arg) => arg === '--target').length !== 1
  )
    throw new GateRefusal('Use long-haul --target <evaluation-id> --route <provider>.');
  const route = provider(option(args, '--route'));
  const target = (await readEvaluationSet()).targets.find(
    (value) => value.id === option(args, '--target') && value.label === 'open'
  );
  if (!target) throw new GateRefusal('Choose a labelled-open evaluation target.');
  const info = await serving(gate.directory);
  // Never let absent/malformed test metadata select launchTarget's development database defaults.
  if (
    typeof info.instance !== 'string' ||
    !/^[a-f0-9]{12}$/.test(info.instance) ||
    !Number.isInteger(info.mongoPort) ||
    info.mongoPort < 1 ||
    info.mongoPort > 65535
  )
    throw new GateRefusal('The gate must name a disposable 12-hex instance and valid local Mongo port.');
  const s = await server();
  const database = s.launchTarget(info.mongoPort, info.instance);
  if (
    !/^coldharvest_test_[a-f0-9]{12}$/.test(database.research) ||
    !/^coldharvest_secrets_test_[a-f0-9]{12}$/.test(database.secrets)
  )
    throw new GateRefusal('The readback target must be a disposable database pair.');
  const connection = s.launchClient(database);
  try {
    // Confirm the readback target/schema before spending on a long model session.
    await connection.connect();
    await s.verifyLaunchReady(connection, database);
    const store = s.openLaunchStore(connection, database);
    return await runLongHaulPart(gate, target, route, (invocationId, wallMs) =>
      readLongHaulObservations((name) => s.launchCollection(store, name), invocationId, wallMs)
    );
  } finally {
    await connection.close();
  }
}

async function report(directory: string, args: readonly string[]): Promise<number> {
  const paths = gatePaths(directory);
  const set = await evaluationSetOf(args);
  // The sets share the results file: the other set's targets are not unknown to this one's report, only left out.
  const other = await readEvaluationSet(evaluationSetFiles[set.format === 'screen-evaluation-set-v2' ? 'v1' : 'v2']);
  const own = new Set(set.targets.map((target) => target.id));
  // The other set's retired cases are its own too.
  const others = new Set([...other.targets, ...(other.retired ?? [])].map((target) => target.id));
  const results = (await readResults(paths.results)).filter(
    (result) => own.has(result.targetId) || !others.has(result.targetId)
  );
  const ledger = new SessionLedger(paths.ledger);
  const lines = [
    ...evaluationLines(set, evaluationReport(set, results)),
    ...expectationLines(set, results),
    ...reserveLines((await ledger.read()).parts),
    ...(await ledger.lines()),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
/** Ends a part whose process died: its spend is whatever the directories made since its start account for. */
async function settle(directory: string): Promise<number> {
  const paths = gatePaths(directory);
  const ledger = new SessionLedger(paths.ledger);
  const open = await ledger.open();
  if (!open) throw new GateRefusal('No part is open.');
  // A part whose process is alive is running, not dead: settling it would end its record under it, admit
  // another part beside it, and lose what it spends from here on.
  const alive = (() => {
    try {
      process.kill(open.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  })();
  if (alive)
    throw new GateRefusal(
      `The part "${open.name}" is still running (process ${open.pid}). It ends by itself; settle is for a part whose process died.`
    );
  const { spend, made } = await partUsage(paths.state, new Set(open.before));
  await ledger.end(open, spend, made);
  process.stdout.write(
    `${open.name} settled: ${spend.measured ? 'about' : 'at least'} $${(spend.microusd / 1e6).toFixed(2)} API-equivalent.\n`
  );
  return 0;
}

/**
 * Reads the last part's spend again from the directories it made, when it ended unmeasured: for a part the
 * ledger could not measure with the reading it had then. It changes what the ledger can read, never what a
 * part may spend; the earlier figure stays in the part's record.
 */
async function remeasure(directory: string): Promise<number> {
  const paths = gatePaths(directory);
  const part = await new SessionLedger(paths.ledger).remeasure(
    (open) => spendSince(paths.state, new Set(open.before)),
    // Every execution on record must still be on disk before anything is read again.
    (open) => missingExecutions(gateEnvironment(directory, process.env), paths.state, open)
  );
  process.stdout.write(
    `${part.name} measured again: ${part.measured ? 'about' : 'at least'} $${((part.spendMicrousd ?? 0) / 1e6).toFixed(2)} API-equivalent (it was at least $${(part.remeasured!.wasMicrousd / 1e6).toFixed(2)}, not measured).${part.measured ? '' : ' It is still not measured: the session stays stopped.'}\n`
  );
  return part.measured ? 0 : 1;
}

export async function liveGate(args: readonly string[]): Promise<number> {
  const [directory, authorization, name, ...rest] = args;
  // The authorization is parsed before anything is read, opened or started.
  if (!directory || !path.isAbsolute(directory) || authorization !== '--authorize-live-calls' || !name) {
    process.stderr.write(usage);
    return 2;
  }
  return withInterrupt(async (signal) => {
    try {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      switch (name) {
        case 'serve':
          return await serve(directory, signal, rest);
        case 'report':
          return await report(directory, rest);
        case 'settle':
          return await settle(directory);
        case 'remeasure':
          return await remeasure(directory);
        case 'account':
          return await account(await gateOf(directory, signal, null), rest);
        case 'evaluate':
          return await evaluate(await gateOf(directory, signal), rest);
        case 'helper-check':
          if (rest.length) throw new GateRefusal('helper-check takes no options.');
          return await helperCheck(directory, signal);
        case 'route-check': {
          const options = routeCheckOptions(rest);
          return await routeCheck(await gateOf(directory, signal, options.policy));
        }
        case 'novelty-spike':
          if (rest.length && (rest.length !== 1 || rest[0] !== 'CH-96'))
            throw new GateRefusal('Use novelty-spike or novelty-spike CH-96.');
          return await runNoveltySpike(await gateOf(directory, signal, 'novelty'), rest.length ? 'CH-96' : 'CH-40');
        case 'verification-claim-spike':
          if (rest.length) throw new GateRefusal('The CH-74 spike takes no arguments.');
          return await runVerificationClaimSpike(await gateOf(directory, signal, 'verification'));
        case 'verification-spike':
          if (rest.length) throw new GateRefusal('The verification-spike part takes no arguments.');
          return await runVerificationSpike(await gateOf(directory, signal, 'verification'));
        case 'pipeline':
          return await pipeline(await gateOf(directory, signal, 'cheap'), rest);
        case 'long-haul':
          return await longHaul(await gateOf(directory, signal, 'long-haul'), rest);
        case 'expiry':
        case 'kill':
          return await recovery(await gateOf(directory, signal), name, rest);
        default:
          process.stderr.write(usage);
          return 2;
      }
    } catch (error) {
      if (!(error instanceof GateRefusal)) throw error;
      process.stderr.write(`Refused: ${error.message}\n`);
      return 3;
    }
  });
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  process.exitCode = await liveGate(process.argv.slice(2));
