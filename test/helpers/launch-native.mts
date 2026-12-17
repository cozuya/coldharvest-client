// Source-only helper: a go-v2 task and its adapter request on the synthetic native executables
// (test/fixtures/native-provider.mjs). Nothing here calls a provider or the service.
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fixtureId, outputFixtures, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import {
  modelOutputGrammar,
  submitToolName,
  submitToolDescription,
  targetCardSchema,
  transportDigest,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v2';
import { launchRequest, type TaskInstructions } from '../../src/launch/engine.ts';
import type { LaunchTask } from '../../src/launch/session.ts';
import { publicationPhase } from './installed-publication.mts';
import { loadLaunchPrepared, saveOutcome } from '../../src/providers/storage.ts';
import { SubscriptionExecutor, type SubscriptionOptions } from '../../src/providers/subscription.ts';

import { fixtureReservation } from './scratch-reservation.mts';

export type Vendor = 'openai' | 'anthropic';
export function launchProfile(
  role: ExecutionProfile['role'],
  provider: Vendor,
  change: (profile: ExecutionProfile) => void = () => {}
): ExecutionProfile {
  const profile = profileFixture(role);
  profile.model = {
    ...profile.model,
    provider,
    capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
  };
  change(profile);
  return profile;
}
export function launchTask(profile: ExecutionProfile, change: Partial<LaunchTask> = {}): LaunchTask {
  const bound = ['novelty', 'solve_preparation', 'solve', 'critique'].includes(profile.role);
  return {
    id: randomUUID(),
    workflowId: fixtureId(1),
    revision: 1,
    state: 'awaiting_input',
    attempt: 1,
    retryOfTaskId: null,
    runId: ['solve_preparation', 'solve', 'critique'].includes(profile.role) ? fixtureId(3) : null,
    targetVersionId: bound ? fixtureId(2) : null,
    profile,
    instructions: { id: fixtureId(4), sha256: '0'.repeat(64), byteLength: 2 },
    input: null,
    execution: null,
    settlement: {
      state: 'pending',
      cause: null,
      check: null,
      validationIssues: [],
      settledAt: null,
      localStop: null,
      lateReceiptEvidenceOnly: false,
    },
    continuation: null,
    critiqueTarget: null,
    ...change,
  };
}
export function launchInstructions(
  profile: ExecutionProfile,
  context: unknown = profile.role === 'target_resolution' ? { offeredTargets: [] } : {}
): TaskInstructions {
  const vendor = profile.model.provider === 'anthropic' ? 'anthropic' : 'openai';
  const grammar = modelOutputGrammar(profile.role, vendor, profile.model.mode);
  return {
    instructions: 'SYNTHETIC role instructions.',
    budget: 'SYNTHETIC budget.',
    submit: { instructions: 'SYNTHETIC submit.', tool: { name: 'submit', description: 'Synthetic.' } },
    suppliedPolicies: [],
    context,
    currentDate: '2026-01-01',
    grammar: { schema: grammar.schema, instructions: grammar.instructions },
  };
}
/** A valid go-v2 output for the role, bound to `launchTask` identities. */
export function launchOutput(role: 'scout' | 'novelty' | 'quick_screen' | 'target_resolution') {
  return structuredClone(outputFixtures()[role]) as Record<string, any>;
}
/** One offered catalog card and the exact resolver output that selects it. */
export function catalogResolution() {
  const output = launchOutput('target_resolution');
  output.catalogChoice = fixtureId(11);
  const candidate = output.candidate;
  const card = targetCardSchema.parse({
    targetId: output.catalogChoice,
    versionId: fixtureId(12),
    targetNo: 11,
    versionNo: 1,
    title: candidate.title,
    aliases: [],
    workType: candidate.workType,
    documentedStatus: {
      ...candidate.documentedStatus,
      // A card shows a source as the catalog stores it, without a stated identifier (go-v2.2).
      sources: candidate.documentedStatus.sources.map((source: Record<string, unknown>) => {
        const { sourceId: _sourceId, ...rest } = source;
        return rest;
      }),
      asOf: { ...candidate.documentedStatus.asOf, originalText: null },
    },
    successStandard: candidate.successStandard,
    typeDetails: {
      statementMarkdown: candidate.statement,
      assumptionsMarkdown: candidate.assumptions,
      resolutionCriteriaMarkdown: candidate.resolutionCriteria,
    },
    fields: [{ id: fixtureId(13), key: 'synthetic-field', label: 'Synthetic field', originalLabel: 'Synthetic field' }],
    scope: candidate.scope,
    questionLocator: candidate.questionLocator,
    layExplanation: candidate.layExplanation,
    solveReady: true,
    admissionHolds: [],
  });
  return { output, card };
}
/** Synthetic `codex` and `claude` executables in `directory`, driven by the scenario this returns a writer for. */
export async function nativeBinaries(directory: string) {
  const bin = path.join(directory, 'bin');
  await fs.mkdir(bin, { mode: 0o700 });
  for (const name of ['codex', 'claude']) {
    await fs.copyFile(new URL('../fixtures/native-provider.mjs', import.meta.url), path.join(bin, name));
    await fs.chmod(path.join(bin, name), 0o700);
  }
  await fs.copyFile(new URL('../fixtures/research-output.mjs', import.meta.url), path.join(bin, 'research-output.mjs'));
  await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}');
  return {
    reserveSpace: fixtureReservation(directory),
    binaries: { codex: path.join(bin, 'codex'), claude: path.join(bin, 'claude') },
    env: { PATH: process.env.PATH, HOME: directory } as NodeJS.ProcessEnv,
    setScenario: (scenario: Record<string, unknown>) =>
      fs.writeFile(path.join(bin, 'scenario.json'), JSON.stringify({ mode: 'success', toolCalls: 1, ...scenario })),
    // The fixture provider may still be writing its last line: only complete lines are read.
    audit: async () => {
      const text = await fs.readFile(path.join(bin, 'audit.ndjson'), 'utf8').catch(() => '');
      return text
        .slice(0, text.lastIndexOf('\n') + 1)
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}
let serial = 0;
/** A scout output with `count` distinct ranked candidates (R5). */
export function rankedScout(count: number) {
  const scout = launchOutput('scout'),
    base = scout.outcome.candidates[0];
  scout.outcome.candidates = Array.from({ length: count }, () => {
    const n = ++serial;
    return {
      ...base,
      title: `Synthetic target ${n}`,
      statement: `Synthetic assertion number ${n}.`,
      canonicalSourceIds: [`synthetic-source-${n}`],
      questionLocator: `Question ${n}`,
    };
  });
  return scout;
}
export async function nativeFixture(
  roots: string[],
  provider: Vendor,
  role: ExecutionProfile['role'] = 'novelty',
  change: (profile: ExecutionProfile) => void = () => {}
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-launch-native-'));
  roots.push(root);
  const native = await nativeBinaries(root);
  const profile = launchProfile(role, provider, change),
    task = launchTask(profile);
  const request = await launchRequest(task, launchInstructions(profile), randomUUID(), {
    selectedFieldKeys: ['synthetic-field'],
  });
  const scenario: Record<string, unknown> = {
    mode: 'success',
    system: request.system,
    user: request.user,
    model: profile.model.modelId,
    effort: profile.model.effort,
    research: null,
    toolCalls: 1,
  };
  const options: SubscriptionOptions = {
    root: path.join(root, 'executions'),
    env: native.env,
    binaries: native.binaries,
    reserveSpace: native.reserveSpace,
    timeoutMs: 10000,
  };
  const setScenario = () => native.setScenario(scenario);
  await setScenario();
  return {
    root,
    profile,
    task,
    request,
    scenario,
    setScenario,
    options,
    executor: new SubscriptionExecutor(options),
    audit: native.audit,
  };
}
/**
 * A synthetic native scenario that answers `task` with a valid output for its role. As a model following its
 * instructions does, it delivers that output through the `submit` tool (R6) and repeats it as the final
 * envelope.
 */
export function roleScenario(task: LaunchTask): Record<string, unknown> {
  const scenario = roleAnswer(task);
  return { ...scenario, submissions: [scenario.research] };
}
function roleAnswer(task: LaunchTask): Record<string, unknown> {
  const fixtures = outputFixtures();
  switch (task.profile.role) {
    case 'scout':
      return { research: rankedScout(1) };
    case 'novelty':
      return { research: { ...launchOutput('novelty'), targetVersionId: task.targetVersionId } };
    case 'solve_preparation':
      return {
        research: {
          kind: 'solve_preparation',
          targetVersionId: task.targetVersionId,
          preparedPrompt: 'Synthetic prepared solve prompt.',
        },
      };
    case 'solve':
      return {
        // The rating the answer repeats, stated first, in prose as models write it.
        checkpoint: {
          text: `Before any work, my rating.\n\n\`\`\`json\n${JSON.stringify({ kind: 'pre_attempt', rating: fixtures.solve.preAttempt })}\n\`\`\`\n`,
        },
        bashCommands: [
          { command: 'python3 check.py', write: 'check.py', writeText: 'print(6 * 7)\n', output: '42' },
          { command: 'python3 check.py > notes.txt', write: 'notes.txt', writeText: 'Synthetic notes: 42\n' },
        ],
        // The same two commands as Codex reports them.
        execCommands: [
          { arguments: { cmd: 'python3 check.py' }, write: 'check.py', writeText: 'print(6 * 7)\n', output: '42\n' },
          {
            arguments: { cmd: 'python3 check.py > notes.txt' },
            write: 'notes.txt',
            writeText: 'Synthetic notes: 42\n',
          },
        ],
        research: {
          format: 'captured-solve-v2',
          result: {
            ...fixtures.solve,
            targetVersionId: task.targetVersionId,
            snapshotId: null,
            findings: fixtures.solve.findings.map((finding) => ({
              ...finding,
              evidenceArtifactIds: [],
              evidencePaths: ['notes.txt'],
              dependsOn: [],
              restates: [],
            })),
          },
          files: [{ path: 'notes.txt' }],
        },
      };
    case 'critique':
      return {
        research: {
          ...fixtures.critique,
          resultRevisionId: task.critiqueTarget!.resultId,
          snapshotId: task.critiqueTarget!.snapshotId,
          findings: task.critiqueTarget!.findingIds.map((findingId) => ({
            findingId,
            verdict: 'supports',
            note: 'Synthetic check.',
          })),
        },
      };
    case 'target_resolution':
      return { research: launchOutput('target_resolution') };
    // The screen of an admin collection (`seed`): no solve follows it.
    case 'quick_screen':
      return { research: launchOutput('quick_screen') };
    default:
      throw new Error(`No scenario for ${task.profile.role}.`);
  }
}

/**
 * The scenario of a packaged client's synthetic executables: one answer per model-facing role, with the
 * placeholders the emulator fills from each request's own output context. A separate process runs them, so
 * nothing can be rewritten per task as `providerNatives` does.
 */
export function packagedScenario(): Record<string, unknown> {
  const task = (role: string) =>
    ({
      profile: { role },
      targetVersionId: '{targetVersionId}',
      critiqueTarget: { resultId: '{resultRevisionId}', snapshotId: '{snapshotId}', findingIds: [] },
    }) as unknown as LaunchTask;
  const critique = roleScenario(task('critique')) as { research: Record<string, unknown> };
  const solve = roleScenario(task('solve'));
  return {
    mode: 'success',
    toolCalls: 1,
    // #192: what the Codex catalog lists to a solve's sandbox probe, which has no request yet: the packaged server's
    // frontier names its models `synthetic-<provider>`; the installed tests' own policies select the others.
    probeModel: 'synthetic-openai',
    probeModels: ['gpt-6-astra', 'gpt-6.2-astra', 'gpt-6.1-terra'],
    launchRoles: {
      scout: roleScenario(task('scout')),
      novelty: roleScenario(task('novelty')),
      novelty_check: {
        research: outputFixtures().novelty_check,
        cases: [
          {
            provider: 'openai',
            scenario: {
              rawResponses: [
                {
                  id: 'novelty-response',
                  usage: {
                    inputTokens: 100,
                    cachedInputTokens: 0,
                    cacheWriteInputTokens: 0,
                    outputTokens: 20,
                    reasoningOutputTokens: 0,
                    totalTokens: 120,
                  },
                },
              ],
            },
          },
          {
            provider: 'anthropic',
            scenario: {
              searchUsage: {
                input_tokens: 100,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 20,
              },
              modelUsage: {
                'claude-sonnet-5-5': {
                  inputTokens: 100,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 0,
                  outputTokens: 20,
                  webSearchRequests: 1,
                },
              },
            },
          },
        ],
      },
      target_resolution: roleScenario(task('target_resolution')),
      quick_screen: roleScenario(task('quick_screen')),
      solve_preparation: roleScenario(task('solve_preparation')),
      compact_solve: solve,
      inline_solve: solve,
      critique: { ...critique, findingTemplate: { verdict: 'supports', note: 'Synthetic check.' } },
      // go-v2.43 (VF2): an approving statement review is back-translated blind and judged; by default they agree.
      verify_backtranslate: publicationPhase('backtranslate', {
        kind: 'verify_backtranslate',
        statement: 'Synthetic plain-mathematics reading of the Lean type.',
      }),
      verify_backjudge: publicationPhase('backjudge', {
        kind: 'verify_backjudge',
        verdict: 'faithful',
        reason: 'Synthetic judge: the reading states the catalog problem.',
      }),
    },
  };
}
/**
 * One synthetic executable per provider under `scratch`, so two solves can run side by side with their own
 * scenarios, and an adapter factory that puts each task's scenario in place before the adapter is used.
 */
/** The key a synthetic model invents for a field when the prompt showed it none to choose from. */
export const unshownFieldKey = 'a-field-key-of-the-models-own';
/**
 * Holds a scripted answer to what the prompt shows. A resolver's candidate may only be assigned fields whose
 * keys the service checks on delivery, and a model can name only a key its task input lists: a scripted key
 * the prompt does not show is replaced by one of the model's own, which the output contract refuses, exactly
 * as it refused the first live resolver (server #50 B06L). Returns the changed scenario, or null when the
 * scripted answer names nothing the prompt does not show.
 */
export function answerFromPrompt(scenario: Record<string, unknown>, user: string): Record<string, unknown> | null {
  const research = scenario.research as
    | { kind?: unknown; candidate?: { fields?: { key: string }[] } | null }
    | undefined;
  const fields = research?.kind === 'target_resolution' ? research.candidate?.fields : undefined;
  if (!fields?.length) return null;
  const lines = user.split('\n');
  let shown: string[] = [];
  try {
    const input = JSON.parse(lines[lines.indexOf('Task input (JSON):') + 1] ?? 'null') as {
      fields?: { key?: unknown }[];
    } | null;
    shown = (input?.fields ?? []).map((field) => String(field.key));
  } catch {
    // No readable task input: nothing was shown.
  }
  if (fields.every((field) => shown.includes(field.key))) return null;
  const changed = {
    ...research,
    candidate: { ...research!.candidate, fields: [{ key: unshownFieldKey, originalLabel: 'Not shown' }] },
  };
  return {
    ...scenario,
    research: changed,
    // What the scripted model submits is that same answer.
    ...(Array.isArray(scenario.submissions)
      ? { submissions: scenario.submissions.map((value) => (value === scenario.research ? changed : value)) }
      : {}),
  };
}
/**
 * Writes a retained usage report (and the ledger it is bound to) into an execution directory: every response
 * priced and the accounting complete, with `change` laid over it. The synthetic executables do not report
 * usage per response, so a test of measured spend states the report itself.
 */
export async function writeUsageReport(
  directory: string,
  change: Record<string, unknown> = {},
  /** What the ledger beside the report holds (the report is bound to these bytes). */
  ledgerContent: Record<string, unknown> = {}
) {
  const ledger = JSON.stringify(ledgerContent);
  await fs.writeFile(path.join(directory, 'usage-ledger.json'), ledger, { mode: 0o600 });
  await fs.writeFile(
    path.join(directory, 'usage-report.json'),
    JSON.stringify({
      format: 'coldharvest-usage-report-v1',
      ledgerSha256: createHash('sha256').update(ledger).digest('hex'),
      pricing: { asOf: '2026-11-07', sources: [], known: true },
      assumptions: [],
      reasons: [],
      accounting: 'complete',
      lowerBound: false,
      responses: 2,
      unpricedResponses: 0,
      longContextResponses: 0,
      tokens: { ordinaryInput: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 },
      estimateMicrousd: {
        ordinaryInput: 100,
        cacheRead: 0,
        cacheWrite: { low: 0, high: 51 },
        output: 200,
        total: { low: 300, high: 351 },
      },
      ...change,
    }),
    { mode: 0o600 }
  );
}
export async function providerNatives(
  scratch: string,
  scenario: (task: LaunchTask) => Record<string, unknown> = roleScenario,
  credential?: SubscriptionOptions['key']
) {
  const dirs = { openai: path.join(scratch, 'native-openai'), anthropic: path.join(scratch, 'native-anthropic') };
  for (const directory of Object.values(dirs)) await fs.mkdir(directory, { recursive: true });
  const openai = await nativeBinaries(dirs.openai),
    anthropic = await nativeBinaries(dirs.anthropic);
  const state = { scenario };
  const set = (task: LaunchTask, scripted = state.scenario(task)) =>
    (task.profile.model.provider === 'openai' ? openai : anthropic).setScenario({
      ...scripted,
      model: task.profile.model.modelId,
      effort: task.profile.model.effort,
    });
  const executors = new Map<string, SubscriptionExecutor>();
  /**
   * The native adapter the route check runs on: the same synthetic executables, answering each check task
   * with a valid output for its role (or with `answer`, to make a route fail). The answer is built as a model
   * would build it: from the prompt alone. An identifier the prompt does not show cannot be answered.
   */
  class CheckExecutor extends SubscriptionExecutor {
    scenario: Record<string, unknown> = {};
    // Every answer does what the check's instructions say: each identifier of `outputBindings` is copied
    // into the output field of the same name, whatever the role. A binding the role's schema has no field
    // for therefore makes the answer invalid, as it would a model's.
    answer: (role: string, context: Record<string, string>) => unknown = (role, context) =>
      role === 'critique'
        ? {
            ...outputFixtures().critique,
            ...context,
            verdict: 'inconclusive',
            targetMatch: 'unclear',
            findings: [],
            objections: [],
          }
        : role === 'solve_preparation'
          ? { kind: 'solve_preparation', ...context, preparedPrompt: 'Route check.' }
          : role === 'novelty'
            ? { ...launchOutput('novelty'), ...context }
            : role === 'scout'
              ? // K3: the scout's check gives a one-entry menu and asks for no_target with its one verdict.
                {
                  kind: 'scout',
                  outcome: {
                    kind: 'no_target',
                    reason: 'This was a route check.',
                    menuNotes: [],
                    verdicts: [
                      {
                        partId: 'route-check:euclid#main#a',
                        significanceAdjustment: 0,
                        tractabilityAdjustment: 0,
                        crowding: 'unknown',
                        source: null,
                        leanSuitability: 'unknown',
                        reason: 'This was a route check.',
                        stars: 1,
                        usableStatement: true,
                      },
                    ],
                    rankingSummary: 'This was a route check.',
                  },
                  retrieval: {
                    checkedAt: '2026-01-01T00:00:00.000Z',
                    checkScope: 'Route check; nothing was searched.',
                    sources: [],
                    materialLeads: [],
                    unresolvedLeads: [],
                  },
                }
              : // The check asks the screen for the verdict `no_target`.
                {
                  ...launchOutput('quick_screen'),
                  ...context,
                  candidate: null,
                  verdict: 'no_target',
                  reason: 'This was a route check.',
                };
    override async prepareLaunch(...args: Parameters<SubscriptionExecutor['prepareLaunch']>) {
      const [request] = args;
      // The task input as the prompt shows it: one line of JSON under its heading.
      const lines = request.user.split('\n');
      const input = JSON.parse(lines[lines.indexOf('Task input (JSON):') + 1] ?? 'null') as {
        outputBindings?: Record<string, string>;
      } | null;
      const research = this.answer(request.task.launch.outputRole, input?.outputBindings ?? {});
      await (request.task.model.provider === 'openai' ? openai : anthropic).setScenario({
        mode: 'success',
        system: request.system,
        user: request.user,
        model: request.task.model.modelId,
        effort: request.task.model.effort,
        research,
        toolCalls: 1,
        submissions: [research],
        ...(request.task.launch.context.declaredStatus ? { statusLine: 'Checking the route' } : {}),
        ...this.scenario,
      });
      return super.prepareLaunch(...args);
    }
  }
  return {
    state,
    /** For `LaunchOptions.native`: the route check's adapter under `root`. */
    native: (root: string) =>
      new CheckExecutor({
        root,
        env: { ...openai.env, HOME: scratch },
        binaries: { codex: openai.binaries.codex, claude: anthropic.binaries.claude },
        timeoutMs: 20000,
      }),
    audits: async () => [...(await openai.audit()), ...(await anthropic.audit())],
    /** The adapter for one task under `root`; its scenario is written before any adapter call returns. */
    executor(task: LaunchTask, root: string, timeoutMs = 20000) {
      const key = `${root}\0${timeoutMs}`;
      const inner =
        executors.get(key) ??
        new SubscriptionExecutor({
          root,
          ...(credential && { key: credential }),
          env: { ...openai.env, HOME: scratch },
          reserveSpace: fixtureReservation(scratch),
          binaries: { codex: openai.binaries.codex, claude: anthropic.binaries.claude },
          timeoutMs,
        });
      executors.set(key, inner);
      const ready = set(task);
      return {
        prepareLaunch: async (...args: Parameters<SubscriptionExecutor['prepareLaunch']>) => {
          await ready;
          // The scripted answer is held to what the prompt shows, as a model's is (`answerFromPrompt`).
          const shown = answerFromPrompt(state.scenario(task), args[0].user);
          if (shown) await set(task, shown);
          return inner.prepareLaunch(...args);
        },
        adoptLaunch: async (...args: Parameters<SubscriptionExecutor['adoptLaunch']>) => (
          await ready, inner.adoptLaunch(...args)
        ),
        // #192: the solve sandbox check runs the same synthetic executables, under this task's scenario.
        solveSandbox: async (...args: Parameters<SubscriptionExecutor['solveSandbox']>) => (
          await ready, inner.solveSandbox(...args)
        ),
        dispatchLaunch: async (...args: Parameters<SubscriptionExecutor['dispatchLaunch']>) => (
          await ready, inner.dispatchLaunch(...args)
        ),
        recoverLaunch: (...args: Parameters<SubscriptionExecutor['recoverLaunch']>) => inner.recoverLaunch(...args),
        cancel: (id: string) => inner.cancel(id),
      };
    },
  };
}

export function computingFixture(
  roots: string[],
  provider: Vendor,
  scratchBytes = 2 * 1024 ** 3,
  deadlineMs?: number,
  modelId?: string,
  paid = false
) {
  return nativeFixture(roots, provider, 'solve', (profile) => {
    if (paid) {
      profile.model.mode = 'api_key';
      profile.harness = 'native_cli';
      profile.limits.tokenEnforcement = 'observed_usage';
    }
    if (modelId) profile.model.modelId = modelId;
    if (deadlineMs !== undefined) profile.limits.deadlineMs = deadlineMs;
    profile.computation = {
      kind: 'sandboxed_execution',
      mode: 'native_sandbox',
      network: 'denied',
      limits: {
        commandOutputBytes: 262144,
        commandWallMs: 600000,
        maxCommands: 400,
        maxFileBytes: 4194304,
        maxFiles: 2048,
        retainedBytes: 2147483648,
        salvageFiles: 4096,
        scratchBytes,
        totalOutputBytes: 16777216,
      },
    };
  });
}

// Reproduce older publication accounting while preserving the original capture and request binding.
export async function legacyPublicationSpend(directory: string, amount: number, dropClaudeEstimate = false) {
  const file = path.join(directory, 'publication-usage.json');
  const settlement = JSON.parse(await fs.readFile(file, 'utf8'));
  const outcomeFile = path.join(directory, 'outcome.json');
  const { outcome } = JSON.parse(await fs.readFile(outcomeFile, 'utf8'));
  const prepared = (await loadLaunchPrepared(path.dirname(directory), path.basename(directory)))!;
  const { request, inputSha256 } = prepared;
  if (dropClaudeEstimate && outcome.usage) {
    delete outcome.usage.claudeCodeListEstimateMicrousd;
    await saveOutcome(prepared, outcome);
  }
  const { identity: _identity, minimumMicrousd: _minimum, ...receipt } = settlement;
  receipt.spendMicrousd = amount;
  const identity = await transportDigest({
    executionId: request.executionId,
    inputSha256,
    outcome,
    ...receipt,
    submitTool: { name: submitToolName, description: submitToolDescription, inputSchema: request.task.launch.grammar },
  });
  await fs.writeFile(file, JSON.stringify({ identity, ...receipt }));
}
