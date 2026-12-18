import { supportsNativeComputation } from '../src/providers/computation-platform.ts';
import { afterEach, type TestContext } from 'node:test';
// #156 HF: run as shards (subscription-N.test.mts), each registering its share of these tests. `shard()` is the
// real `test` for this shard's cases (called here, so each keeps its own location) and a no-op for the others.
import { shard } from './helpers/shard.mts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  researchFixtures,
  researchNextFixtures,
  researchProfileFixtures,
  researchReliabilityFixtures,
  researchCompactFixtures,
} from '@coldharvest/contracts/go-v1/fixtures';
import { canonicalTransportJson, profileObservationSchema, runtimeCapabilityInput } from '@coldharvest/contracts/go-v1';
import { latestWins, nativeInput, SubscriptionExecutor } from '../src/providers/subscription.ts';
import {
  ProviderError,
  classifyFailure,
  parseResearch,
  outputSchema,
  archivalUsage,
  type ExecutionOutcome,
  type ExecutionRequest,
  type PreparedExecution,
  type ProviderEvent,
  type ReturnedResearch,
  type ResearchResult,
  codexTurnInputChars,
} from '../src/providers/types.ts';
import { NativeProcess, nativeEnvironment } from '../src/providers/process.ts';
import { codexArgs } from '../src/providers/codex.ts';
import { replayLines } from '../scripts/stream-fixture.mts';
import { CLAUDE_HELP_FLAGS, CLAUDE_HIDDEN_FLAGS, claudeArgs } from '../src/providers/claude.ts';
import {
  codexBuiltInWebInstructions,
  codexRuntimeInstructions,
  codexRuntimeInstructionsBefore,
  codexRuntimeControls,
  hasCodexRuntimeControls,
} from '../src/providers/codex-runtime.ts';
import { codexBuiltInWebComputationInstructions, hasCodexComputationControls } from '../src/providers/codex-sandbox.ts';
import { ProfileBudget, unavailableUsage } from '../src/providers/profile-budget.ts';
import { recoverCaptures, recoverReceipt } from '../src/providers/receipt.ts';
import { digest, saveOutcome } from '../src/providers/storage.ts';
import { publicComputation, readComputationEvidence } from '../src/workflow/computation-evidence.ts';
import { LocalUi } from '../src/ui/local.ts';
import { ResearchUi } from '../src/ui/research.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;

async function harnessRecord(directory: string) {
  return JSON.parse(await fs.readFile(path.join(directory, 'harness.json'), 'utf8'));
}

for (const codexVersion of ['0.163.0', '0.164.0']) {
  shard()(
    `Codex ${codexVersion}: prepare records the version, catalog, structured retrieval and terminal recovery`,
    async () => {
      const f = await fixture('openai', 'catalog_paged');
      f.scenario.codexVersion = codexVersion;
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      assert.equal(prepared.adapterVersion, codexVersion);
      assert.equal(JSON.parse(prepared.input).adapterVersion, codexVersion);
      const before = await fs.readFile(path.join(prepared.directory, 'prepared.json'));
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.state, 'returned');
      assert.equal(outcome.failure, null);
      assert.deepEqual(outcome.research, f.research);
      const audit = await f.audit();
      assert.equal(audit.filter((row) => row.method === 'model/list').length, 4);
      assert(
        audit.findIndex((row) => row.method === 'model/list') < audit.findIndex((row) => row.method === 'thread/start')
      );
      // Terminal transfer remains readable when the native installation has since changed.
      f.scenario.codexVersion = '0.999.0';
      await f.setScenario();
      const restarted = new SubscriptionExecutor(f.options);
      assert.deepEqual(await restarted.recoverKnown(prepared), outcome);
      assert.deepEqual(await restarted.dispatch(prepared, signal()), outcome);
      assert.deepEqual(await f.audit(), audit);
      assert.deepEqual(await fs.readFile(path.join(prepared.directory, 'prepared.json')), before);
    }
  );

  shard()(`Codex ${codexVersion}: a mid-invocation harness swap is recorded and the task continues`, async () => {
    const f = await fixture('openai');
    f.scenario.codexVersion = codexVersion;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const before = await fs.readFile(path.join(prepared.directory, 'prepared.json'));
    const swapped = codexVersion === '0.163.0' ? '0.164.0' : '0.163.0';
    f.scenario.codexVersion = swapped;
    await f.setScenario();
    const events: ProviderEvent[] = [];
    const outcome = await new SubscriptionExecutor(f.options).dispatch(prepared, signal(), async (event) => {
      events.push(event);
    });
    assert.equal(outcome.state, 'returned');
    assert.equal(outcome.failure, null);
    const harness = {
      harness: 'codex',
      command: f.options.binaries!.codex,
      path: await fs.realpath(f.options.binaries!.codex),
      version: swapped,
      preparedVersion: codexVersion,
      initializedVersion: swapped,
    };
    assert.deepEqual(events.filter((event) => event.kind === 'harness').at(-1), { kind: 'harness', harness });
    assert.equal(outcome.harnessVersion, swapped);
    assert.deepEqual(await harnessRecord(prepared.directory), harness);
    assert.equal(outcome.detail, undefined);
    // The acknowledged input keeps its truthful preparation version and bytes.
    assert.deepEqual(await fs.readFile(path.join(prepared.directory, 'prepared.json')), before);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
}

for (const codexVersion of ['0.162.0', '0.164.1', '0.165.0', '0.164.0-dev', '9.0.0']) {
  shard()(`Codex ${codexVersion} runs when its behaviour checks pass (versions are not gated)`, async () => {
    const f = await fixture('openai');
    f.scenario.codexVersion = codexVersion;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    assert.equal(prepared.adapterVersion, codexVersion);
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'returned');
    assert.equal((await harnessRecord(prepared.directory)).version, codexVersion);
  });
}

for (const provider of ['openai', 'anthropic'] as const)
  shard()(`${provider}: unrecognized version output is a named capability error before any handshake`, async () => {
    const f = await fixture(provider);
    f.scenario.versionOutput = 'unexpected banner';
    await f.setScenario();
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (e: unknown) =>
        e instanceof ProviderError &&
        e.kind === 'unsupported_capability' &&
        e.message.includes('missing or mismatched recognizable version output')
    );
    assert(!(await f.audit()).some((row) => row.kind === 'rpc' || row.kind === 'dispatch'));
  });

for (const provider of ['openai', 'anthropic'] as const)
  shard()(`${provider}: a legacy unsupported_version receipt remains recoverable without native access`, async () => {
    const f = await fixture(provider);
    const prepared = await f.executor.prepare(f.request, signal());
    const legacy: ExecutionOutcome = {
      identity: {
        executionId: f.request.executionId,
        taskId: f.request.task.id,
        requestedModel: f.request.task.model.modelId,
        requestedEffort: f.request.task.model.effort,
        effectiveModel: null,
        effectiveEffort: null,
        sessionId: null,
        requestId: null,
      },
      state: 'rejected_before_execution',
      failure: 'unsupported_version',
      research: null,
      observedTools: [],
      usage: null,
      directory: prepared.directory,
    };
    await saveOutcome(prepared, legacy);
    const before = await f.audit();
    const restarted = new SubscriptionExecutor(f.options);
    assert.deepEqual(await restarted.recoverKnown(prepared), legacy);
    assert.deepEqual(await restarted.dispatch(prepared, signal()), legacy);
    assert.deepEqual(await f.audit(), before);
  });

for (const method of ['config/read', 'model/list'])
  shard()(
    `Codex lacking ${method} (JSON-RPC method not found) is a named capability stop, not network uncertainty`,
    async () => {
      const f = await fixture('openai');
      f.scenario.codexVersion = '0.150.0';
      f.scenario.missingMethods = [method];
      await f.setScenario();
      await assert.rejects(f.executor.prepare(f.request, signal()), (e) => {
        assert(e instanceof ProviderError && e.kind === 'unsupported_capability');
        assert.equal(e.detail, `Codex 0.150.0: missing or mismatched app-server ${method}`);
        return true;
      });
      assert(!(await f.audit()).some((row) => row.method === 'thread/start' || row.kind === 'dispatch'));
    }
  );
shard()('Codex lacking a dispatch-time method records a named pre-execution rejection', async () => {
  const f = await fixture('openai');
  assert(f.request.task.model.capabilities.includes('retrieval'));
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.codexVersion = '0.150.0';
  f.scenario.missingMethods = ['configRequirements/read'];
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(outcome.failure, 'unsupported_capability');
  assert.equal(outcome.detail, 'Codex 0.150.0: missing or mismatched app-server configRequirements/read');
  assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
  assert(!(await f.audit()).some((row) => row.method === 'thread/start' || row.kind === 'dispatch'));
});

for (const provider of ['openai', 'anthropic'] as const)
  shard()(
    `${provider}: a failed best-effort harness.json write never turns a returned task into a storage stop`,
    async () => {
      const f = await fixture(provider);
      const prepared = await f.executor.prepare(f.request, signal());
      await fs.writeFile(path.join(prepared.directory, 'harness.json'), 'pre-existing', { mode: 0o600 });
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.state, 'returned');
      assert.equal(outcome.failure, null);
      assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
    }
  );

shard()('Codex initialization reporting another version is recorded, not fatal', async () => {
  const f = await fixture('openai');
  f.scenario.initializeVersion = '0.165.0';
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'returned');
  const harness = await harnessRecord(prepared.directory);
  assert.equal(harness.version, '0.164.0');
  assert.equal(harness.initializedVersion, '0.165.0');
});

for (const mode of ['signed_out', 'catalog_malformed', 'catalog_loop', 'catalog_unbounded']) {
  shard()(`Codex ${mode} refuses before any thread and bounds metadata requests`, async () => {
    const f = await fixture('openai', mode);
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (e: unknown) =>
        e instanceof ProviderError && e.kind === (mode === 'signed_out' ? 'authentication' : 'unsupported_capability')
    );
    const audit = await f.audit();
    assert(!audit.some((row) => row.method === 'thread/start' || row.method === 'turn/start'));
    assert(audit.filter((row) => row.method === 'model/list').length <= 10);
  });
}

for (const endpoint of [
  'https://example.invalid/backend-api/',
  'https://chatgpt.com.example.invalid/backend-api/',
  'https://chatgpt.com@evil.invalid/backend-api/',
  'https://chatgpt.com/backend-api/?token=synthetic',
  'http://chatgpt.com/backend-api/',
]) {
  shard()(`Codex rejects endpoint override ${endpoint}`, async () => {
    const f = await fixture('openai');
    f.scenario.chatgptEndpoint = endpoint;
    await f.setScenario();
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (e: unknown) => e instanceof ProviderError && e.kind === 'unsupported_capability'
    );
    assert(!(await f.audit()).some((row) => row.method === 'thread/start' || row.method === 'turn/start'));
  });
}

shard()('Codex catalog confirms Luna low and refuses none despite config echo capability', async () => {
  const f = await fixture('openai');
  f.request.task.model.modelId = 'gpt-6-luna';
  f.request.task.model.effort = 'low';
  f.scenario.model = 'gpt-6-luna';
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.identity.effectiveModel, 'gpt-6-luna');
  assert.equal(outcome.identity.effectiveEffort, 'low');

  const unsupported = await fixture('openai');
  unsupported.request.task.model.modelId = 'gpt-6-luna';
  unsupported.request.task.model.effort = 'none';
  unsupported.scenario.model = 'gpt-6-luna';
  await unsupported.setScenario();
  await assert.rejects(
    unsupported.executor.prepare(unsupported.request, signal()),
    (e: unknown) => e instanceof ProviderError && e.kind === 'unsupported_capability'
  );
  assert(!(await unsupported.audit()).some((row) => row.method === 'thread/start' || row.method === 'turn/start'));
});

for (const problem of ['missing', 'duplicate', 'effort', 'modality']) {
  shard()(`Codex catalog ${problem} stops before inference at preparation and after restart`, async () => {
    const f = await fixture('openai');
    const prepared = await f.executor.prepare(f.request, signal());
    const model = {
      model: f.scenario.model,
      supportedReasoningEfforts: [{ reasoningEffort: f.request.task.model.effort }],
      inputModalities: ['text'],
      upgrade: 'never-use-this-fallback',
      description: 'synthetic-catalog-private-data',
    };
    f.scenario.catalog =
      problem === 'missing'
        ? []
        : problem === 'duplicate'
          ? [model, model]
          : [
              {
                ...model,
                ...(problem === 'effort' ? { supportedReasoningEfforts: [] } : { inputModalities: ['image'] }),
              },
            ];
    await f.setScenario();
    const outcome = await new SubscriptionExecutor(f.options).dispatch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, 'unsupported_capability');
    assert(!(await f.audit()).some((row) => row.method === 'thread/start' || row.method === 'turn/start'));
    const bytes = await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8');
    assert(!bytes.includes('synthetic-catalog-private-data'));
    f.request.executionId = randomUUID();
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (e: unknown) => e instanceof ProviderError && e.kind === 'unsupported_capability'
    );
  });
}

async function fixture(provider: 'openai' | 'anthropic' = 'openai', mode = 'success', timeoutMs = 10000) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-native-fixture-'));
  roots.push(root);
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin, { mode: 0o700 });
  for (const name of ['codex', 'claude']) {
    await fs.copyFile(new URL('./fixtures/native-provider.mjs', import.meta.url), path.join(bin, name));
    await fs.chmod(path.join(bin, name), 0o700);
  }
  await fs.copyFile(new URL('./fixtures/research-output.mjs', import.meta.url), path.join(bin, 'research-output.mjs'));
  await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}');
  const shared = await researchFixtures();
  const task = structuredClone(shared.task);
  task.model.provider = provider;
  const request: ExecutionRequest = {
    executionId: randomUUID(),
    task,
    system: 'SYNTHETIC private system\nverbatim é',
    user: 'SYNTHETIC user\nverbatim 漢字',
  };
  const research: ReturnedResearch = {
    result: shared.outputs.find((output) => output.kind === 'scout')!,
    files: [{ path: 'notes.txt', text: 'Synthetic returned research' }],
  };
  const scenario: {
    reservedWebRunModels?: string[];
    replayTurnFile?: string;
    skipStarted?: boolean;
    lateRawStatus?: string;
    earlyRawStatus?: string;
    repeatCompletion?: string;
    replayIds?: { threadId: string; turnId: string };
    mode: string;
    system: string;
    user: string;
    model: string;
    research: ResearchResult;
    finalText?: string;
    expectOutputSchema?: unknown;
    terminalStatus?: string;
    terminalSession?: string | null;
    terminalRequest?: string;
    terminalError?: unknown;
    errorBeforeTerminal?: unknown;
    terminalIsError?: boolean;
    malformedBeforeTerminal?: boolean;
    omitTerminal?: boolean;
    genericError?: unknown;
    toolCalls: number;
    codexVersion?: string;
    versionOutput?: string;
    missingControls?: string[];
    missingMethods?: string[];
    noRawEventSchema?: boolean;
    unknownFeatures?: string[];
    missingHelpFlags?: string[];
    rejectRawEvents?: boolean;
    initializeVersion?: string;
    chatgptEndpoint?: string;
    catalog?: unknown[];
    claudeVersion?: string;
    maxToolCalls?: number;
    effort?: string | null;
    threadEffort?: unknown;
    actions?: string[];
    directCommands?: Record<string, unknown>[];
    failedCalls?: number[];
    repeatCalls?: boolean;
    pendingActions?: 'absent' | 'other';
    noUsage?: boolean;
    negativeZeroUsage?: boolean;
    modelUsage?: Record<string, unknown>;
    finalUsage?: Record<string, unknown>;
    internalTools?: string[];
    internalUsage?: Record<string, number>;
    rawFirst?: boolean;
    omitRawRetrieval?: boolean;
    omitRawStatus?: boolean;
    rawStatus?: string;
    usageTotals?: Record<string, number>[];
    rawResponses?: { id: string; usage?: Record<string, number> | null }[];
    streamUsage?: { id: string; outputTokens?: number; omitUsage?: boolean; startUsage?: Record<string, unknown> }[];
    sandboxMode?: string;
    accountDelayMs?: number;
    computationBurst?: string;
    fillScratch?: { burst?: string; files?: number; directories?: number; growBytes?: number };
    batchedCommands?: boolean;
    uncountedCommand?: 'completed' | 'started' | 'local_shell';
    execCommands?: {
      fill?: { files: number; runtimeFiles?: number };
      readStatus?: boolean;
      rawArguments?: string;
      rawOutput?: string;
      wallSeconds?: number;
      name?: string;
      arguments?: Record<string, unknown>;
      write?: string;
      writeNameHex?: string;
      companion?: 'before' | 'after';
      writeText?: string;
      writeBase64?: string;
      running?: boolean;
      exitCode?: number;
      output?: string;
    }[];
    activeProfile?: unknown;
    threadSandbox?: unknown;
    filesystemMerge?: Record<string, string>;
    permissionMerge?: Record<string, unknown>;
    shellEnvironmentMerge?: Record<string, unknown>;
    bashCommands?: {
      fill?: { files: number; runtimeFiles?: number };
      readStatus?: boolean;
      input?: unknown;
      hostSpool?: boolean;
      delay?: number;
      command?: string;
      write?: string;
      writeText?: string;
      writeBase64?: string;
      runtimeWrite?: string;
      exitCode?: number;
      output?: string;
      isError?: unknown;
    }[];
    proseOnlyHelpFlags?: string[];
  } = {
    mode,
    system: request.system,
    user: request.user,
    model: request.task.model.modelId,
    research,
    toolCalls: 1,
  };
  const setScenario = async () => fs.writeFile(path.join(bin, 'scenario.json'), JSON.stringify(scenario));
  await setScenario();
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OPENAI_API_KEY: 'must-never-reach-native',
    ANTHROPIC_API_KEY: 'must-never-reach-native',
    NODE_OPTIONS: '--invalid-test-option',
  };
  const options = {
    root: path.join(root, 'executions'),
    env,
    binaries: { codex: path.join(bin, 'codex'), claude: path.join(bin, 'claude') },
    timeoutMs,
  };
  const executor = new SubscriptionExecutor(options);
  // The fixture provider may still be writing its last line: only complete lines are read.
  const audit = async (): Promise<any[]> => {
    const text = await fs.readFile(path.join(bin, 'audit.ndjson'), 'utf8');
    return text
      .slice(0, text.lastIndexOf('\n') + 1)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  return { root, options, executor, request, research, scenario, setScenario, audit, shared };
}

for (const provider of ['openai', 'anthropic'] as const) {
  shard()(`${provider}: normalized source references preserve the original native capture`, async () => {
    const f = await fixture(provider);
    if (f.research.result.kind !== 'scout') throw new Error('Expected scout fixture');
    const raw = 'HTTPS://EXAMPLE.ORG:443';
    f.research.result.retrieval.sources[0]!.url = raw;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(
      (outcome.research!.result as typeof f.research.result).retrieval.sources[0]!.url,
      'https://example.org/'
    );
    assert((await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8')).includes(raw));
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
  shard()(`${provider}: 12,000 streamed deltas retain a valid final result within byte limits`, async () => {
    const f = await fixture(provider, 'deltas');
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.state, 'returned');
    assert.deepEqual(outcome.research, f.research);
    if (provider === 'anthropic')
      assert.equal((outcome.usage?.[f.request.task.model.modelId] as any).costUSD, '0.0123');
  });
  shard()(
    `${provider}: native protocol captures exact private input, returned files and recovery without another dispatch`,
    async () => {
      const f = await fixture(provider);
      const prepared = await f.executor.prepare(f.request, signal());
      const input = JSON.parse(prepared.input);
      assert.equal(input.system, f.request.system);
      assert.equal(input.user, f.request.user);
      assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
      const events: ProviderEvent[] = [];
      const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
        events.push(event);
      });
      assert.equal(outcome.failure, null);
      assert.equal(outcome.state, 'returned');
      assert.deepEqual(outcome.research, f.research);
      assert.equal(outcome.identity.effectiveModel, f.request.task.model.modelId);
      assert(outcome.identity.sessionId);
      assert(outcome.identity.requestId);
      const again = new SubscriptionExecutor(f.options);
      assert.deepEqual(await again.recoverKnown(prepared), outcome);
      assert.deepEqual(await again.dispatch(prepared, signal()), outcome);
      const captures = await recoverCaptures(f.options.root, prepared);
      assert.deepEqual(
        captures?.map((file) => file.name),
        provider === 'openai' ? ['stdout.ndjson'] : ['stderr.ndjson', 'stdout.ndjson']
      );
      for (const capture of captures!) {
        const bytes = await fs.readFile(path.join(prepared.directory, capture.name));
        assert.equal(capture.sha256, digest(bytes));
        assert.equal(capture.byteLength, bytes.length);
      }
      assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
      for (const name of await fs.readdir(prepared.directory))
        assert.equal((await fs.stat(path.join(prepared.directory, name))).mode & 0o777, 0o600);
      assert(!JSON.stringify(events).includes('SYNTHETIC private'));
      const calls = await f.audit();
      assert(!JSON.stringify(calls).includes('rateLimits/read'));
      assert(!JSON.stringify(calls).includes('usage/read'));
      assert(!JSON.stringify(calls.filter((row) => row.kind === 'launch')).includes(f.request.system));
    }
  );
  shard()(
    `${provider}: rollback halts before any later tool approval and retains exposed replacement identity`,
    async () => {
      const f = await fixture(provider, 'rollback');
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, 'model_rollback');
      assert.equal(outcome.identity.effectiveModel, 'replacement-model');
      assert.deepEqual(outcome.observedTools, []);
      const calls = await f.audit();
      assert.equal(calls.filter((row) => row.kind === 'dispatch').length, 1);
      assert(!calls.some((row) => row.id === 900));
    }
  );
  for (const mode of ['allowance', 'rate', 'disconnect', 'partial'] as const)
    shard()(`${provider}: ${mode} preserves dispatch uncertainty and never silently retries`, async () => {
      const f = await fixture(provider, mode);
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.state, 'unknown');
      assert.equal(
        outcome.failure,
        mode === 'allowance'
          ? 'allowance_exhausted'
          : mode === 'rate'
            ? 'rate_limited'
            : mode === 'partial'
              ? 'invalid_output'
              : 'transport'
      );
      assert.equal(outcome.research, null);
      assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
      assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
      if (mode === 'partial')
        assert.match(
          await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8'),
          /meaningful incomplete native response/
        );
    });
  shard()(`${provider}: API-authenticated native CLI is rejected without model execution`, async () => {
    const f = await fixture(provider, 'api_auth');
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (error: unknown) => error instanceof ProviderError && error.kind === 'authentication'
    );
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
  });
  shard()(`${provider}: cancellation stops a bounded native process and leaves durable unknown state`, async () => {
    const f = await fixture(provider, 'hang');
    const prepared = await f.executor.prepare(f.request, signal());
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      timer = setTimeout(() => controller.abort(), 150);
      const outcome = await f.executor.dispatch(prepared, controller.signal);
      assert.equal(outcome.failure, 'cancelled');
      const launch = (await f.audit()).filter((row) => row.kind === 'launch').at(-1);
      assert.throws(() => process.kill(launch.pid, 0), { code: 'ESRCH' });
    } finally {
      clearTimeout(timer);
    }
  });
}

for (const provider of ['openai', 'anthropic'] as const) {
  shard()(`${provider}: an input prepared under another harness version runs and records both versions`, async () => {
    const f = await fixture(provider);
    let prepared = await f.executor.prepare(f.request, signal());
    const input = JSON.parse(prepared.input);
    input.adapterVersion = 'previous-native-version';
    const bytes = canonicalTransportJson(input);
    prepared = { ...prepared, input: bytes, inputSha256: digest(bytes), adapterVersion: input.adapterVersion };
    await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(prepared));
    const outcome = await new SubscriptionExecutor(f.options).dispatch(prepared, signal());
    assert.equal(outcome.state, 'returned');
    const harness = await harnessRecord(prepared.directory);
    assert.equal(harness.preparedVersion, 'previous-native-version');
    assert.equal(harness.version, provider === 'openai' ? '0.164.0' : '2.1.284');
  });
  for (const changed of ['outputSchema', 'nativeControls'] as const)
    shard()(`${provider}: cached ${changed} drift is a durable rejection before new native work`, async () => {
      const f = await fixture(provider);
      let prepared = await f.executor.prepare(f.request, signal());
      const input = JSON.parse(prepared.input);
      if (changed === 'outputSchema') input.outputSchema = { type: 'object', required: ['legacyResult'] };
      else input.nativeControls = ['--legacy-native-control'];
      const bytes = canonicalTransportJson(input);
      prepared = { ...prepared, input: bytes, inputSha256: digest(bytes) };
      await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(prepared));
      const before = await f.audit();
      const restarted = new SubscriptionExecutor(f.options);
      const outcome = await restarted.dispatch(prepared, signal());
      assert.equal(outcome.state, 'rejected_before_execution');
      assert.equal(outcome.failure, 'unsupported_capability');
      assert.equal(outcome.detail, 'acknowledged input matching current client adapter controls');
      assert.deepEqual(await restarted.recoverKnown(prepared), outcome);
      assert.deepEqual(await restarted.dispatch(prepared, signal()), outcome);
      assert.deepEqual(await f.audit(), before, 'no native probes or task start after incompatible cached input');
    });
  shard()(`${provider}: a current prepared input survives executor restart before its only dispatch`, async () => {
    const f = await fixture(provider, provider === 'openai' ? 'unordered_controls' : 'success');
    const original = await f.executor.prepare(f.request, signal());
    const prepared = JSON.parse(await fs.readFile(path.join(original.directory, 'prepared.json'), 'utf8'));
    const restarted = new SubscriptionExecutor(f.options);
    const outcome = await restarted.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.deepEqual(await restarted.dispatch(prepared, signal()), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
  shard()(`${provider}: a terminal receipt remains recoverable with an older native input envelope`, async () => {
    const f = await fixture(provider);
    let prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    // Represent an intact receipt written by a prior client version. Its private
    // input binding differs from today's envelope, but the output needs no new call.
    const input = JSON.parse(prepared.input);
    delete input.nativeControls;
    const bytes = canonicalTransportJson(input);
    prepared = { ...prepared, input: bytes, inputSha256: digest(bytes) };
    await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(prepared));
    const receiptPath = path.join(prepared.directory, 'outcome.json');
    const receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8'));
    receipt.inputSha256 = prepared.inputSha256;
    await fs.writeFile(receiptPath, canonicalTransportJson(receipt));
    const before = await f.audit();
    const restarted = new SubscriptionExecutor(f.options);
    assert.deepEqual(await restarted.recoverKnown(prepared), outcome);
    assert.deepEqual(await restarted.dispatch(prepared, signal()), outcome);
    assert.deepEqual(await f.audit(), before);
  });
}

shard()('Codex exposed startup model mismatch rejects before turn/start', async () => {
  const f = await fixture('openai', 'startup_rollback');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(outcome.failure, 'model_rollback');
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
});

shard()('Codex private effort echo is retained without reaching terminal output or turn/start', async () => {
  const f = await fixture('openai', 'effort_echo');
  const prepared = await f.executor.prepare(f.request, signal());
  let output = '';
  const stream = {
    write: (text: string) => {
      output += text;
    },
  };
  const ui = new LocalUi({
    invocationCwd: f.root,
    commandName: 'ch',
    version: 'test',
    profile: LOCAL_DEVELOPMENT,
    env: {},
    stdout: stream,
    stderr: stream,
  });
  const view = new ResearchUi(ui);
  try {
    await view.task(f.request.task);
    const outcome = await f.executor.dispatch(prepared, signal(), (event) => view.activity(f.request.task, event));
    await view.received(f.request.task, outcome);
    assert.equal(outcome.failure, 'model_rollback');
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.identity.effectiveEffort, f.request.system);
    assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
    assert(!output.includes('SYNTHETIC private system'));
    assert(!output.includes('verbatim'));
    assert.match(output, /Effective effort unrecognized/);
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  } finally {
    await ui.close();
  }
});

for (const mode of [
  'managed_search_disabled',
  'managed_search_denied',
  'managed_search_empty',
  'managed_search_forced',
])
  shard()(`Codex ${mode} rejects unavailable or unrequested retrieval before a thread starts`, async () => {
    const f = await fixture('openai', mode);
    if (mode === 'managed_search_forced') {
      // Preparation permits a role that does not require retrieval; managed native
      // configuration must still reject forcing an unrequested capability.
      f.request.task.kind = 'solve_preparation';
      f.request.task.runId = randomUUID();
      f.request.task.problemVersionId = randomUUID();
      f.request.task.model.capabilities = f.request.task.model.capabilities.filter((value) => value !== 'retrieval');
    }
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, 'unsupported_capability');
    assert(!(await f.audit()).some((row) => row.method === 'thread/start' || row.method === 'turn/start'));
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });

shard()('Codex can use live retrieval when native requirements explicitly allow it', async () => {
  const f = await fixture('openai', 'managed_search_allowed');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.state, 'returned');
  assert.deepEqual(outcome.observedTools, ['webSearch']);
});

for (const mode of ['pre_turn_error', 'pre_turn_rollback'])
  shard()(`Codex ${mode} records a locally unsent request as rejected before execution`, async () => {
    const f = await fixture('openai', mode);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, mode === 'pre_turn_error' ? 'rate_limited' : 'model_rollback');
    assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
    if (mode === 'pre_turn_rollback') assert.equal(outcome.identity.effectiveModel, 'replacement-model');
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });

for (const provider of ['openai', 'anthropic'] as const)
  shard()(`${provider} preserves a leading U+FEFF in exact prompts through dispatch and recovery`, async () => {
    const f = await fixture(provider);
    f.request.system = '\ufeff' + f.request.system;
    f.request.user = '\ufeff' + f.request.user;
    f.scenario.system = f.request.system;
    f.scenario.user = f.request.user;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    assert.deepEqual(await fs.readFile(path.join(prepared.directory, 'system.txt')), Buffer.from(f.request.system));
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.state, 'returned');
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });

for (const field of ['system', 'user'] as const)
  shard()(`ill-formed ${field} input is a classified unsupported request before native access`, async () => {
    const f = await fixture();
    f.request[field] = 'invalid\ud835';
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (error: unknown) => error instanceof ProviderError && error.kind === 'unsupported_capability'
    );
    await assert.rejects(f.audit(), { code: 'ENOENT' });
  });
shard()(
  'a durable unknown dispatch marker cannot be reexecuted; altered identity cannot recover another result',
  async () => {
    const f = await fixture();
    const prepared = await f.executor.prepare(f.request, signal());
    await fs.writeFile(path.join(prepared.directory, 'dispatch.json'), '{}', { mode: 0o600 });
    assert.equal(await f.executor.recoverKnown(prepared), null);
    await assert.rejects(
      f.executor.dispatch(prepared, signal()),
      (e: unknown) => e instanceof ProviderError && e.kind === 'unknown'
    );
    await assert.rejects(
      f.executor.recoverKnown({ ...prepared, request: { ...prepared.request, executionId: randomUUID() } }),
      ProviderError
    );
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
  }
);
shard()('role parsing reuses contract semantics, exact target identity, and safe returned file paths', async () => {
  const f = await fixture();
  for (const output of f.shared.outputs) {
    const task = structuredClone(f.request.task);
    task.kind = output.kind;
    if ('problemVersionId' in output) task.problemVersionId = output.problemVersionId;
    if (output.kind === 'critique')
      task.critiqueTarget = { resultRevisionId: output.resultRevisionId, snapshotId: output.snapshotId };
    const result =
      output.kind === 'solve_preparation'
        ? { ...output, preparedPrompt: 'Synthetic private generated instructions' }
        : output.kind === 'solve'
          ? { ...output, snapshotId: null }
          : output;
    const request = { ...f.request, task };
    assert.deepEqual(parseResearch(request, { result, files: [] }), { result, files: [] });
    assert.throws(() => parseResearch(request, { result, files: [{ path: '../escape', text: 'bad' }] }), ProviderError);
    assert.throws(
      () => parseResearch(request, { result, files: [{ path: '.claude/settings.json', text: 'bad' }] }),
      ProviderError
    );
    if ('problemVersionId' in result)
      assert.throws(
        () => parseResearch(request, { result: { ...result, problemVersionId: randomUUID() }, files: [] }),
        ProviderError
      );
  }
  assert.throws(() => parseResearch(f.request, undefined), ProviderError);
  for (const name of ['AGENTS.override.md', 'dir/CLAUDE.local.md', 'Dir/claude.LOCAL.MD'])
    assert.throws(
      () => parseResearch(f.request, { result: f.research.result, files: [{ path: name, text: 'bad' }] }),
      ProviderError
    );
  for (const names of [
    ['proof', 'proof/lemma.lean'],
    ['Proof/lemma.lean', 'PROOF'],
  ])
    assert.throws(
      () =>
        parseResearch(f.request, { result: f.research.result, files: names.map((path) => ({ path, text: 'bad' })) }),
      ProviderError
    );
});

shard()('Codex disables inherited telemetry and MCP entries with literal CLI keys', async () => {
  const f = await fixture();
  const prepared = await f.executor.prepare(f.request, signal());
  assert.deepEqual(prepared.controls, { 'mcp_servers.unrelated.enabled': false });
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  for (const call of (await f.audit()).filter((row) => row.kind === 'launch' && row.args.includes('app-server'))) {
    assert(call.args.includes('otel.exporter="none"'));
    assert(call.args.includes('otel.log_user_prompt=false'));
  }
});

shard()('Codex unrepresentable inherited names fail preparation before dispatch', async () => {
  const f = await fixture('openai', 'mcp_special');
  await assert.rejects(
    f.executor.prepare(f.request, signal()),
    (e: unknown) => e instanceof ProviderError && e.kind === 'unsupported_capability'
  );
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
});

for (const mode of ['received_failure', 'received_disconnect'])
  shard()(`Codex ${mode} retains already returned research for local recovery`, async () => {
    const f = await fixture('openai', mode);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.failure, mode === 'received_failure' ? 'rate_limited' : 'transport');
    assert.deepEqual(outcome.research, f.research);
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });

shard()('Claude helper usage is retained separately from primary model identity', async () => {
  const f = await fixture('anthropic', 'helper_usage');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.identity.effectiveModel, f.request.task.model.modelId);
  assert.deepEqual(outcome.usage?.['native-retrieval-helper'], {
    inputTokens: 42,
    outputTokens: 21,
    costUSD: '0.00001',
  });
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});

shard()('error classification ignores usage, elapsed time and returned research', () => {
  assert.equal(
    classifyFailure({ subtype: 'error_max_turns', duration_ms: 429, usage: { input_tokens: 401 } }),
    'turn_limit'
  );
  assert.equal(
    classifyFailure({
      subtype: 'error_during_execution',
      duration_ms: 429,
      usage: { input_tokens: 401 },
      result: 'allowance usage limit',
    }),
    'transport'
  );
  assert.equal(classifyFailure({ error: { status: 429 } }), 'rate_limited');
  assert.equal(classifyFailure({ error: { status: 401 } }), 'authentication');
  assert.equal(
    classifyFailure({ error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } }),
    'rate_limited'
  );
  assert.equal(
    classifyFailure({ error: { codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } } }),
    'authentication'
  );
  assert.equal(classifyFailure({ error: { codexErrorInfo: 'cyberPolicy' } }), 'refusal');
  for (const error of [
    { status: 429, type: 'content_filter' },
    { status: 429, code: 'flagged_prompt' },
    { code: 'invalid_request', message: 'Invalid prompt: the prompt was flagged.' },
    { error: { codexErrorInfo: { cyberPolicy: {} } } },
  ])
    assert.equal(classifyFailure(error), 'refusal');
});

shard()('native connectivity settings survive while endpoint/key/insecure startup overrides do not', () => {
  const env = nativeEnvironment(
    {
      HTTPS_PROXY: 'http://local-proxy.invalid',
      NO_PROXY: 'localhost',
      NODE_EXTRA_CA_CERTS: '/private/company.pem',
      OPENAI_BASE_URL: 'https://wrong.invalid',
      OPENAI_API_KEY: 'secret',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
    },
    '/private/task'
  );
  assert.equal(env.HTTPS_PROXY, 'http://local-proxy.invalid');
  assert.equal(env.NO_PROXY, 'localhost');
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/private/company.pem');
  assert.equal(env.OPENAI_BASE_URL, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
  assert.equal(env.XDG_RUNTIME_DIR, '/run/user/1000');
  for (const key of [
    'DISABLE_TELEMETRY',
    'DO_NOT_TRACK',
    'DISABLE_ERROR_REPORTING',
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    // Issue 28 B04: process-scoped compile-cache suppression; an inherited value cannot re-enable it.
    'NODE_DISABLE_COMPILE_CACHE',
  ])
    assert.equal(env[key], '1');
  assert.equal(
    nativeEnvironment({ NODE_DISABLE_COMPILE_CACHE: '0', NODE_COMPILE_CACHE: '/tmp/x' }, '/t')
      .NODE_DISABLE_COMPILE_CACHE,
    '1'
  );
  assert.equal(nativeEnvironment({ NODE_COMPILE_CACHE: '/tmp/x' }, '/t').NODE_COMPILE_CACHE, undefined);
});

for (const mode of ['malformed_initialize', 'null_initialize', 'malformed_error'])
  shard()(
    `Codex ${mode} settles its pending request and permits a corrected setup retry`,
    { timeout: 5000 },
    async () => {
      const f = await fixture('openai', mode);
      await assert.rejects(
        f.executor.prepare(f.request, signal()),
        (e: unknown) => e instanceof ProviderError && e.kind === 'invalid_output'
      );
      f.scenario.mode = 'success';
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      assert.equal((await f.executor.dispatch(prepared, signal())).state, 'returned');
    }
  );

shard()('malformed Codex turn reply settles as uncertain invalid output', { timeout: 5000 }, async () => {
  const f = await fixture('openai', 'malformed_turn');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'unknown');
  assert.equal(outcome.failure, 'invalid_output');
});

shard()('setup retry retains the same exact request and never overwrites a prepared execution', async () => {
  const f = await fixture();
  const missing = new SubscriptionExecutor({
    ...f.options,
    binaries: { ...f.options.binaries, codex: path.join(f.root, 'missing') },
  });
  await assert.rejects(
    missing.prepare(f.request, signal()),
    (e: unknown) => e instanceof ProviderError && e.kind === 'missing_binary'
  );
  await assert.rejects(
    f.executor.prepare({ ...f.request, user: 'different request' }, signal()),
    (e: unknown) => e instanceof ProviderError && e.kind === 'storage'
  );
  const prepared = await f.executor.prepare(f.request, signal());
  await assert.rejects(
    f.executor.prepare(f.request, signal()),
    (e: unknown) => e instanceof ProviderError && e.kind === 'unknown'
  );
  assert.equal((await f.executor.dispatch(prepared, signal())).state, 'returned');
});

shard()('concurrent preparation claims permit only one native preflight', async () => {
  const f = await fixture();
  const outcomes = await Promise.allSettled([
    f.executor.prepare(f.request, signal()),
    new SubscriptionExecutor(f.options).prepare(f.request, signal()),
  ]);
  assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
  assert.equal((await f.audit()).filter((row) => row.kind === 'launch' && row.args.includes('app-server')).length, 1);
});

shard()('Codex excludes configuration credentials and diagnostics from captured research', async () => {
  const f = await fixture();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'returned');
  for (const name of await fs.readdir(prepared.directory)) {
    const bytes = await fs.readFile(path.join(prepared.directory, name), 'utf8');
    assert(!bytes.includes('synthetic-native-config-secret'), name);
    assert(!bytes.includes('synthetic-native-header-secret'), name);
  }
  const stream = await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8');
  assert(stream.includes('agentMessage'));
  assert(!stream.includes('mcp_servers'));
});

for (const mode of ['buffered', 'buffered_replacement'])
  shard()(`Codex ${mode} distinguishes transient buffering from an effective model change`, async () => {
    const f = await fixture('openai', mode);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, mode === 'buffered' ? null : 'model_rollback');
    assert.equal(
      outcome.identity.effectiveModel,
      mode === 'buffered' ? f.request.task.model.modelId : 'replacement-model'
    );
    if (mode === 'buffered_replacement') assert.deepEqual(outcome.observedTools, []);
  });

for (const provider of ['openai', 'anthropic'] as const)
  shard()(`${provider} failed version probe is a named capability error, not native authentication`, async () => {
    const f = await fixture(provider, 'version_failure');
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (e: unknown) =>
        e instanceof ProviderError &&
        e.kind === 'unsupported_capability' &&
        e.detail ===
          `${provider === 'openai' ? 'Codex' : 'Claude Code'} version unavailable: missing or mismatched version probe`
    );
  });

shard()('Claude failed auth probe still reports authentication', async () => {
  const f = await fixture('anthropic', 'auth_failure');
  await assert.rejects(
    f.executor.prepare(f.request, signal()),
    (e: unknown) => e instanceof ProviderError && e.kind === 'authentication'
  );
});

async function eventually(check: () => Promise<boolean>, timeout = 5000): Promise<void> {
  const start = performance.now();
  while (!(await check())) {
    assert(performance.now() - start < timeout, 'owned fixture did not reach the expected state');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

shard()('Claude does not receive a prompt before delayed capture setup succeeds', { timeout: 10000 }, async (t) => {
  const f = await fixture('anthropic');
  const prepared = await f.executor.prepare(f.request, signal());
  const original = filesystem.open;
  let opened!: () => void;
  let failCapture!: (error: Error) => void;
  const opening = new Promise<void>((resolve) => {
    opened = resolve;
  });
  filesystem.open = (async (...args: Parameters<typeof original>) => {
    if (String(args[0]) === path.join(prepared.directory, 'stdout.ndjson'))
      return new Promise<fs.FileHandle>((_, reject) => {
        failCapture = reject;
        opened();
      });
    return original(...args);
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => {
    filesystem.open = original;
    syncBuiltinESMExports();
  });
  const execution = f.executor.dispatch(prepared, signal());
  const rejected = assert.rejects(execution, (e: unknown) => e instanceof ProviderError && e.kind === 'storage');
  await opening;
  await eventually(async () => (await f.audit()).some((row) => row.kind === 'launch' && row.args.includes('--print')));
  assert(!(await f.audit()).some((row) => row.kind === 'dispatch'));
  failCapture(new Error('synthetic capture failure'));
  await rejected;
  assert(!(await f.audit()).some((row) => row.kind === 'dispatch'));
});

shard()('Codex accepts a notification split across the preflight capture boundary', async () => {
  const f = await fixture('openai', 'chunked_config');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.state, 'returned');
  assert(
    !(await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8')).includes(
      'synthetic-native-config-secret'
    )
  );
});

shard()(
  'Claude capture readiness after native timeout cannot submit or mark the task dispatched',
  {
    timeout: 5000,
  },
  async (t) => {
    const f = await fixture('anthropic', 'success', 100);
    const prepared = await f.executor.prepare(f.request, signal());
    let timedOut = false;
    const stop = NativeProcess.prototype.stop;
    t.mock.method(
      NativeProcess.prototype,
      'stop',
      function (this: NativeProcess, ...args: Parameters<NativeProcess['stop']>) {
        stop.apply(this, args);
        if (args[0] === 'timeout') timedOut = true;
      }
    );
    const original = filesystem.open;
    let opened!: () => void;
    let release!: () => void;
    const opening = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    filesystem.open = (async (...args: Parameters<typeof original>) => {
      const handle = await original(...args);
      if (String(args[0]) === path.join(prepared.directory, 'stdout.ndjson')) {
        opened();
        await gate;
      }
      return handle;
    }) as typeof original;
    syncBuiltinESMExports();
    t.after(() => {
      filesystem.open = original;
      syncBuiltinESMExports();
    });
    const execution = f.executor.dispatch(prepared, signal());
    void execution.catch(() => {}); // Still awaited below, including on assertion failure.
    try {
      await opening;
      // The deadline can expire before the executable starts on a slower machine. Observe
      // the actual timeout, not an audit event that a correctly stopped child may never emit.
      await eventually(async () => timedOut, 2000);
      release();
      const outcome = await execution;
      assert.equal(outcome.state, 'rejected_before_execution');
      assert.equal(outcome.failure, 'timeout');
      assert(!(await f.audit()).some((row) => row.kind === 'dispatch'));
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    } finally {
      release();
      await execution.catch(() => {});
    }
  }
);

shard()('research beyond the return budget keeps its output_limit classification on recovery', async () => {
  const f = await fixture('openai', 'success', 20000);
  f.scenario.research.files = Array.from({ length: 6 }, (_, i) => ({
    path: `large-${i}.txt`,
    text: 'x'.repeat(3 * 1024 * 1024),
  }));
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'output_limit');
  assert.equal(outcome.state, 'unknown');
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});

// A process's group and whether it is a zombie: /proc on Linux, ps on macOS. Null once it is gone.
async function processInfo(pid: number): Promise<{ group: number; zombie: boolean } | null> {
  if (process.platform === 'linux') {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
    if (!stat) return null;
    const fields = stat.split(') ')[1]!.split(' ');
    return { group: Number(fields[2]), zombie: fields[0]!.startsWith('Z') };
  }
  const [group, state] = spawnSync('ps', ['-o', 'pgid=,stat=', '-p', String(pid)], { encoding: 'utf8' })
    .stdout.trim()
    .split(/\s+/);
  return group ? { group: Number(group), zombie: state!.startsWith('Z') } : null;
}

for (const ending of ['exit', 'SIGHUP', 'SIGKILL'] as const)
  shard()(
    `native supervisor settles its group when the parent receives ${ending}`,
    {
      skip: process.platform === 'win32',
      timeout: 10000,
    },
    async () => {
      const f = await fixture('anthropic', 'hang');
      const driver = path.join(f.root, 'parent.mjs');
      const requestFile = path.join(f.root, 'request.json');
      await fs.writeFile(requestFile, JSON.stringify(f.request), { mode: 0o600 });
      await fs.writeFile(
        driver,
        `import {SubscriptionExecutor} from ${JSON.stringify(new URL('../src/providers/subscription.ts', import.meta.url).href)};
import {readFile} from 'node:fs/promises';
process.on('message', () => process.exit(23));
const executor = new SubscriptionExecutor(${JSON.stringify(f.options)});
const request = JSON.parse(await readFile(${JSON.stringify(requestFile)}, 'utf8'));
const prepared = await executor.prepare(request, new AbortController().signal);
await executor.dispatch(prepared, new AbortController().signal);
`,
        { mode: 0o600 }
      );
      const parent = spawn(process.execPath, [driver], {
        env: { PATH: process.env.PATH, HOME: f.root },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      const closed = once(parent, 'close');
      let group: number | undefined;
      try {
        await eventually(async () => (await f.audit().catch(() => [])).some((row) => row.kind === 'dispatch'));
        const launch = (await f.audit()).filter((row) => row.kind === 'launch' && row.args.includes('--print')).at(-1);
        group = (await processInfo(launch.pid))!.group;
        assert(group > 1 && group !== process.pid && group !== parent.pid);
        if (ending === 'exit') parent.send('exit');
        else parent.kill(ending);
        await closed;
        await eventually(async () => {
          const current = await processInfo(launch.pid);
          return !current || current.zombie;
        });
      } finally {
        if (parent.exitCode === null && parent.signalCode === null) {
          parent.kill('SIGKILL');
          await closed;
        }
        if (group) {
          try {
            process.kill(-group, 'SIGKILL');
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
          }
        }
      }
    }
  );

shard()('all role wire schemas use the supported structured-output subset and retain strict objects', () => {
  const keywords = new Set([
    'type',
    'properties',
    'additionalProperties',
    'required',
    'items',
    'enum',
    'anyOf',
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minimum',
    'maximum',
    'pattern',
    'format',
    '$defs',
    '$ref',
    'description',
  ]);
  function check(node: any): void {
    for (const key of Object.keys(node)) assert(keywords.has(key), key);
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
    }
    for (const child of Object.values(node.properties ?? {})) check(child);
    for (const child of Object.values(node.$defs ?? {})) check(child);
    if (node.items) check(node.items);
    for (const child of node.anyOf ?? []) check(child);
  }
  for (const role of ['scout', 'quick_screen', 'novelty', 'solve_preparation', 'solve', 'critique'] as const)
    check(outputSchema(role));
});

shard()('Codex large escaped research fits the event envelope and retains its full files', async () => {
  const f = await fixture('openai', 'success', 20000);
  f.scenario.research.files = [0, 1, 2].map((i) => ({ path: `large-${i}.txt`, text: '"\\\n'.repeat(500000) }));
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.deepEqual(outcome.research?.files, f.scenario.research.files);
});

shard()('Codex retryable native stream error stays in the same turn and can complete', async () => {
  const f = await fixture('openai', 'native_retry');
  const prepared = await f.executor.prepare(f.request, signal());
  const events: ProviderEvent[] = [];
  const outcome = await f.executor.dispatch(prepared, signal(), async (e) => {
    events.push(e);
  });
  assert.equal(outcome.failure, null);
  assert.equal(outcome.state, 'returned');
  assert(events.some((e) => e.kind === 'activity' && e.activity === 'retrying'));
  assert.equal((await f.audit()).filter((row) => row.method === 'turn/start').length, 1);
});

for (const mode of ['rpc_reject', 'rpc_unknown', 'lost_reply'])
  shard()(`Codex ${mode} distinguishes proven rejection from uncertain work`, async () => {
    const f = await fixture('openai', mode);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, mode === 'rpc_reject' ? 'rejected_before_execution' : 'unknown');
    assert.equal(outcome.failure, mode === 'rpc_reject' ? 'unsupported_capability' : 'transport');
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });

shard()('Codex names an input_too_large turn refusal instead of a mismatched interface', async () => {
  const f = await fixture('openai', 'input_too_large');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'rejected_before_execution');
  // K4: a length refusal is its own class, never a missing capability.
  assert.equal(outcome.failure, 'input_too_large');
  // The app-server's own initialized version names the harness that refused.
  assert.match(outcome.detail ?? '', /^Codex [^ :]+: turn input above its 1,048,576-character limit$/);
});

shard()(
  'a first Codex turn over its character limit is refused at dispatch before any harness process runs',
  async () => {
    const f = await fixture('openai');
    // Code points are counted: a supplementary character is one character, not two UTF-16 units.
    for (const [user, refused] of [
      ['\u{1F600}'.repeat(codexTurnInputChars - 1024), false],
      ['x'.repeat(codexTurnInputChars + 1), true],
    ] as const) {
      // A first session is prepared and registered as usual, so its refusal settles the task.
      const prepared = await f.executor.prepare({ ...f.request, executionId: randomUUID(), user }, signal());
      const before = (await f.audit()).length;
      const outcome = await f.executor.dispatch(prepared, signal());
      const detail = `Codex ${prepared.adapterVersion}: turn input above its 1,048,576-character limit`;
      if (!refused) {
        // It passed the check: the harness was started and asked for a thread.
        assert.notEqual(outcome.detail, detail);
        assert((await f.audit()).slice(before).some((row) => row.method === 'thread/start'));
        continue;
      }
      assert.equal(outcome.state, 'rejected_before_execution');
      assert.equal(outcome.failure, 'input_too_large');
      assert.equal(outcome.detail, detail);
      assert.deepEqual((await f.audit()).slice(before), []);
    }
  }
);

for (const stage of ['starting', 'identity', 'retrieval'])
  shard()(`cancellation releases a stalled ${stage} event sink and aborts its signal`, { timeout: 5000 }, async () => {
    const f = await fixture();
    const prepared = await f.executor.prepare(f.request, signal());
    let seen!: () => void;
    let sinkSignal: AbortSignal | undefined;
    const pending = new Promise<void>((resolve) => {
      seen = resolve;
    });
    const execution = f.executor.dispatch(prepared, signal(), async (event, deliverySignal) => {
      if (event.kind === stage || (event.kind === 'activity' && event.activity === stage)) {
        sinkSignal = deliverySignal;
        seen();
        await new Promise<void>(() => {});
      }
    });
    await pending;
    f.executor.cancel(prepared.request.executionId);
    const outcome = await execution;
    assert.equal(outcome.failure, 'cancelled');
    if (stage === 'starting') {
      assert.equal(outcome.state, 'rejected_before_execution');
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    }
    assert.equal(sinkSignal?.aborted, true);
  });

shard()(
  'stalled initial event delivery reaches a bounded storage failure without a native probe',
  {
    timeout: 5000,
  },
  async () => {
    const f = await fixture('openai', 'success', 80);
    const prepared = await f.executor.prepare(f.request, signal());
    const before = await f.audit();
    const outcome = await f.executor.dispatch(prepared, signal(), async () => new Promise<void>(() => {}));
    assert.equal(outcome.failure, 'storage');
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    assert.deepEqual(await f.audit(), before);
  }
);

shard()('already aborted executor entries return classified cancellation', async () => {
  const f = await fixture();
  const aborted = AbortSignal.abort();
  await assert.rejects(
    f.executor.prepare(f.request, aborted),
    (e: unknown) => e instanceof ProviderError && e.kind === 'cancelled'
  );
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, aborted);
  assert.equal(outcome.failure, 'cancelled');
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});

shard()('truncated protocol capture is synced before close; sync failures remain explicit', async (t) => {
  const f = await fixture();
  const probe = await fs.open(path.join(f.root, 'probe'), 'wx', 0o600);
  const prototype = Object.getPrototypeOf(probe);
  const original = prototype.sync;
  await probe.close();
  let calls = 0;
  let fail = false;
  t.mock.method(prototype, 'sync', async function (this: fs.FileHandle) {
    calls++;
    if (fail) throw new Error('synthetic fsync failure');
    await original.call(this);
  });
  for (const name of ['synced', 'failed']) {
    const directory = path.join(f.root, name);
    await fs.mkdir(directory, { mode: 0o700 });
    const native = new NativeProcess({
      binary: process.execPath,
      args: ['-e', 'process.stdout.write("{partial")'],
      cwd: directory,
      env: { PATH: process.env.PATH },
      signal: signal(),
      timeoutMs: 1000,
      capture: directory,
      json: true,
    });
    native.end();
    await native.done;
    // Either stream can finish first; a failed stderr sync may precede the stdout parse error.
    if (fail) assert(['storage', 'invalid_output'].includes(native.failure!));
    else assert.equal(native.failure, 'invalid_output');
    assert.equal(native.captureFailure, fail);
    assert.equal(await fs.readFile(path.join(directory, 'stdout.ndjson'), 'utf8'), '{partial');
    fail = true;
  }
  assert.equal(calls, 4);
});

shard()('an intentional author shutdown retains a trailing partial frame as raw capture', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-author-stream-'));
  roots.push(directory);
  const frame = '{"accepted":true}\n{"partial":';
  const native = new NativeProcess({
    binary: process.execPath,
    args: ['-e', 'process.stdout.write(' + JSON.stringify(frame) + '); setInterval(() => {}, 1000)'],
    cwd: directory,
    env: { PATH: process.env.PATH },
    signal: signal(),
    timeoutMs: 5000,
    json: true,
    capture: directory,
    onMessage: () => native.stopAfterSubmission(),
  });
  native.end();
  await native.done;
  assert.equal(native.failure, null);
  assert.equal(await fs.readFile(path.join(directory, 'stdout.ndjson'), 'utf8'), frame);
});

for (const refusal of ['exiting', 'persistent'] as const)
  shard()(`a group kill refused with EPERM (${refusal}) is rechecked before reporting a failure`, async (t) => {
    // macOS answers EPERM, not ESRCH, while the group's members are exiting; a refusal that
    // outlasts the leader is a real loss of control. Simulated here so every platform covers it.
    const real = process.kill.bind(process);
    let refused = 0;
    t.mock.method(process, 'kill', (pid: number, kill?: NodeJS.Signals | number) => {
      if (pid < 0 && (refusal === 'persistent' || refused === 0)) {
        refused++;
        throw Object.assign(new Error('synthetic refusal'), { code: 'EPERM' });
      }
      return real(pid, kill);
    });
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-native-eperm-'));
    roots.push(directory);
    const native = new NativeProcess({
      binary: process.execPath,
      args: ['-e', 'process.stdout.write("done")'],
      cwd: directory,
      env: { PATH: process.env.PATH },
      signal: signal(),
      timeoutMs: 5000,
    });
    native.end();
    await native.done;
    assert.equal(native.stdout, 'done');
    assert.equal(native.exitCode, 0);
    assert.equal(native.failure, refusal === 'persistent' ? 'transport' : null);
    assert(refusal === 'persistent' ? refused > 2 : refused === 1);
  });

shard()('a cancellation during the post-close group recheck does not relabel a finished run', async (t) => {
  // At most two refusals precede the recheck (the native_exit kill and the exit SIGTERM), so the
  // fourth refused kill is inside it. Cancelling there must not turn a finished run into a failure;
  // the run deadline is cleared at the same point.
  const real = process.kill.bind(process);
  const controller = new AbortController();
  let refused = 0;
  t.mock.method(process, 'kill', (pid: number, kill?: NodeJS.Signals | number) => {
    if (pid < 0 && refused < 6) {
      if (++refused === 4) controller.abort();
      throw Object.assign(new Error('synthetic refusal'), { code: 'EPERM' });
    }
    return real(pid, kill);
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-native-settle-'));
  roots.push(directory);
  const native = new NativeProcess({
    binary: process.execPath,
    args: ['-e', 'process.stdout.write("done")'],
    cwd: directory,
    env: { PATH: process.env.PATH },
    signal: controller.signal,
    timeoutMs: 10000,
  });
  native.end();
  await native.done;
  assert.equal(controller.signal.aborted, true);
  assert.equal(native.stdout, 'done');
  assert.equal(native.failure, null);
  assert.equal(refused, 6);
});

shard()('a refused kill at the forced cutoff reports loss of group control, not a timeout', async (t) => {
  const real = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid: number, kill?: NodeJS.Signals | number) => {
    if (pid < 0) throw Object.assign(new Error('synthetic refusal'), { code: 'EPERM' });
    return real(pid, kill);
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-native-cutoff-'));
  roots.push(directory);
  // The native exits but leaves a detached descendant holding its stdout open past the cutoff.
  const native = new NativeProcess({
    binary: process.execPath,
    args: [
      '-e',
      `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:['ignore','inherit','ignore']});process.stdout.write(String(c.pid));c.unref();`,
    ],
    cwd: directory,
    env: { PATH: process.env.PATH },
    signal: signal(),
    timeoutMs: 10000,
  });
  native.end();
  try {
    await native.done;
    assert.equal(native.failure, 'transport');
    assert.equal(native.localProcessStopped, false);
  } finally {
    t.mock.restoreAll();
    const descendant = Number(native.stdout);
    if (descendant > 1) {
      try {
        process.kill(-descendant, 'SIGKILL');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      }
    }
  }
});

for (const failure of ['malformed_json', 'rejected_event'])
  shard()(`raw capture drains native shutdown output after ${failure}`, { timeout: 5000 }, async () => {
    const f = await fixture();
    const tail = 'meaningful retained shutdown research '.repeat(2048);
    const first = failure === 'malformed_json' ? '{broken}\n' : '{}\n';
    const native = new NativeProcess({
      binary: process.execPath,
      args: [
        '-e',
        `let stopping=false;
        process.on('SIGTERM',()=>{if(stopping)return;stopping=true;process.stdout.end(${JSON.stringify(tail)},()=>process.exit(0));});
        process.stdout.write(${JSON.stringify(first)});setInterval(()=>{},1000);`,
      ],
      cwd: f.root,
      env: {},
      signal: signal(),
      timeoutMs: 3000,
      capture: f.root,
      json: true,
      onMessage: () => {
        throw new ProviderError('unsupported_capability');
      },
    });
    native.end();
    await native.done;
    assert.equal(native.failure, failure === 'malformed_json' ? 'invalid_output' : 'unsupported_capability');
    assert.equal(native.captureFailure, false);
    assert.equal(await fs.readFile(path.join(f.root, 'stdout.ndjson'), 'utf8'), first + tail);
  });

shard()(
  'native exit cannot leave output draining past its bound through a detached writer',
  {
    skip: process.platform === 'win32',
    timeout: 5000,
  },
  async () => {
    const f = await fixture();
    const pidFile = path.join(f.root, 'detached-pid');
    const writer = `import {writeFileSync} from 'node:fs';
    writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
    process.send('ready');setInterval(()=>{},1000);`;
    const script = `import {spawn} from 'node:child_process';
    const child=spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(writer)}],
      {detached:true,stdio:['ignore','inherit','ignore','ipc']});
    child.once('message',()=>process.exit(0));`;
    const native = new NativeProcess({
      binary: process.execPath,
      args: ['--input-type=module', '-e', script],
      cwd: f.root,
      env: {},
      signal: signal(),
      timeoutMs: 1000,
    });
    let deadline: NodeJS.Timeout | undefined;
    try {
      native.end();
      await Promise.race([
        native.done,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('native drain did not settle')), 3000);
        }),
      ]);
      assert.equal(native.exitCode, 0);
      assert.equal(native.failure, 'timeout');
    } finally {
      clearTimeout(deadline);
      native.stop('cancelled');
      const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => '0'));
      if (pid > 1) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await native.done;
    }
  }
);

for (const provider of ['openai', 'anthropic'] as const)
  shard()(`${provider} ill-formed research produces a recoverable invalid-output receipt`, async () => {
    const f = await fixture(provider);
    assert(!('format' in f.scenario.research));
    f.scenario.research.files[0]!.text = '\ud835';
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, 'invalid_output');
    assert.equal(outcome.research, null);
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    assert((await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8')).includes('ud835'));
  });

shard()('usage preserves fractional numbers, normalizes negative zero and rejects noncanonical text', () => {
  const usage = archivalUsage({ negativeZero: -0, cost: 0.0123 });
  assert(Object.is(usage.negativeZero, 0));
  assert.equal(usage.cost, '0.0123');
  for (const malformed of [{ key: '\ud835' }, { ['\ud835']: 'value' }])
    assert.throws(
      () => archivalUsage(malformed),
      (error: unknown) => error instanceof ProviderError && error.kind === 'invalid_output'
    );
});

shard()('changed private prompt bytes and unsafe files stop before a native dispatch', async () => {
  const f = await fixture();
  const prepared = await f.executor.prepare(f.request, signal());
  await fs.writeFile(path.join(prepared.directory, 'system.txt'), 'changed after preparation');
  await assert.rejects(
    f.executor.dispatch(prepared, signal()),
    (e: unknown) => e instanceof ProviderError && e.kind === 'storage'
  );
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
  await fs.writeFile(path.join(prepared.directory, 'system.txt'), f.request.system);
  await fs.chmod(path.join(prepared.directory, 'prepared.json'), 0o644);
  await assert.rejects(f.executor.dispatch(prepared, signal()), ProviderError);
});

shard()('corrupted valid-JSON returned content fails its durable digest without redispatch', async () => {
  const f = await fixture();
  const prepared = await f.executor.prepare(f.request, signal());
  await f.executor.dispatch(prepared, signal());
  const file = path.join(prepared.directory, 'outcome.json');
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  saved.outcome.research.files[0].text = 'changed after receiving';
  await fs.writeFile(file, JSON.stringify(saved));
  await assert.rejects(
    f.executor.recoverKnown(prepared),
    (e: unknown) => e instanceof ProviderError && e.kind === 'storage'
  );
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
});

shard()('missing executable is setup failure, and no installer or alternate adapter is invoked', async () => {
  const f = await fixture();
  const executor = new SubscriptionExecutor({
    ...f.options,
    binaries: { ...f.options.binaries, codex: path.join(f.root, 'missing-codex') },
  });
  await assert.rejects(
    executor.prepare(f.request, signal()),
    (e: unknown) => e instanceof ProviderError && e.kind === 'missing_binary'
  );
  await assert.rejects(f.audit(), { code: 'ENOENT' });
});

shard()('explicit cancellation can stop preparation-to-spawn handoff without losing its request', async () => {
  const f = await fixture('openai', 'hang');
  const prepared = await f.executor.prepare(f.request, signal());
  const pending = f.executor.dispatch(prepared, signal());
  f.executor.cancel(prepared.request.executionId);
  const outcome = await pending;
  assert.equal(outcome.failure, 'cancelled');
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
  assert.equal(await fs.readFile(path.join(prepared.directory, 'system.txt'), 'utf8'), f.request.system);
});

shard()('native timeout is bounded and cannot reopen an uncertain slot', async () => {
  const f = await fixture('anthropic', 'hang', 100);
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'timeout');
  assert.equal(outcome.state, 'unknown');
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});

shard()(
  'a native descendant is terminated even if it closes inherited output descriptors',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    const f = await fixture('anthropic', 'descendant');
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'returned');
    const descendant = (await f.audit()).find((row) => row.kind === 'descendant');
    assert(descendant);
    // PID 1 may not have reaped the killed orphan yet. A zombie cannot run or retain descriptors.
    const state = await processInfo(descendant.pid);
    assert(!state || state.zombie, JSON.stringify(state));
  }
);

shard()('failed durable event delivery stops work and cannot be called success', async () => {
  const f = await fixture();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
    if (event.kind === 'identity') throw new Error('synthetic local persistence failure');
  });
  assert.equal(outcome.failure, 'storage');
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
});

shard()(
  'failed initial event persistence retains a known pre-execution rejection without dispatch probes',
  async () => {
    const f = await fixture();
    const prepared = await f.executor.prepare(f.request, signal());
    const before = await f.audit();
    const outcome = await f.executor.dispatch(prepared, signal(), async () => {
      throw new Error('synthetic persistence failure');
    });
    assert.equal(outcome.failure, 'storage');
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
    assert.deepEqual(await f.audit(), before);
  }
);

shard()('Codex waits for durable thread identity before writing turn/start', async () => {
  const f = await fixture();
  const prepared = await f.executor.prepare(f.request, signal());
  let seen!: () => void;
  let reject!: (error: Error) => void;
  const identity = new Promise<void>((resolve) => {
    seen = resolve;
  });
  const pending = new Promise<void>((_, no) => {
    reject = no;
  });
  const execution = f.executor.dispatch(prepared, signal(), async (event) => {
    if (event.kind === 'identity') {
      seen();
      await pending;
    }
  });
  await identity;
  assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
  reject(new Error('synthetic persistence failure'));
  const outcome = await execution;
  assert.equal(outcome.failure, 'storage');
  assert.equal(outcome.state, 'rejected_before_execution');
  assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
});

shard()('Claude native login changed after preparation is rejected before inference', async () => {
  const f = await fixture('anthropic');
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.mode = 'api_auth';
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(outcome.failure, 'authentication');
  assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 0);
});

for (const [mode, reason] of [
  ['assistant_auth', 'authentication'],
  ['native_retry', 'transport'],
  ['refusal', 'refusal'],
  ['fallback', 'model_rollback'],
  ['native_limit', 'allowance_exhausted'],
] as const)
  shard()(`Claude ${mode} event stops without repeating the dispatched task`, async () => {
    const f = await fixture('anthropic', mode);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, reason);
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.research, null);
    assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    if (mode === 'fallback') assert.equal(outcome.identity.effectiveModel, 'replacement-model');
  });

for (const [mode, detail] of [
  ['model_not_found', 'HTTP 404 (model_not_found)'],
  ['model_not_found_without_status', 'model_not_found'],
  ['assistant_invalid_request', undefined],
] as const)
  shard()(`Claude ${mode} preserves a fixed diagnostic without changing failure classification`, async () => {
    const f = await fixture('anthropic', mode);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, 'unsupported_capability');
    assert.equal(outcome.detail, detail);
    assert.equal(outcome.research, null);
    assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });

shard()('Claude passive allowance warning does not become a preflight veto', async () => {
  const f = await fixture('anthropic', 'native_warning');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.state, 'returned');
});

shard()(
  'source-only smoke refuses missing authorization before native access, then runs only the named fixture',
  async () => {
    const f = await fixture();
    const script = new URL('../scripts/native-smoke.mts', import.meta.url);
    const unauthorized = spawnSync(
      process.execPath,
      [script.pathname, '--request', '/missing', '--state', '/missing'],
      {
        encoding: 'utf8',
      }
    );
    assert.equal(unauthorized.status, 2);
    await assert.rejects(f.audit(), { code: 'ENOENT' });
    const request = path.join(f.root, 'smoke.json');
    await fs.writeFile(request, JSON.stringify(f.request), { mode: 0o600 });
    const result = spawnSync(
      process.execPath,
      [script.pathname, '--authorize-native-usage', '--request', request, '--state', path.join(f.root, 'smoke-state')],
      {
        encoding: 'utf8',
        timeout: 15000,
        env: { HOME: f.root, PATH: `${path.dirname(f.options.binaries.codex)}:${process.env.PATH}` },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /NATIVE_SMOKE_PASS provider=openai/);
    assert(!result.stdout.includes(f.request.system));
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  }
);

for (const provider of ['openai', 'anthropic'] as const) {
  for (const role of ['scout', 'quick_screen', 'novelty', 'solve_preparation', 'solve', 'critique'] as const) {
    for (const mode of ['no_retrieval', 'retrieval_started', 'success']) {
      shard()(`${provider}: ${role} requires completed retrieval when applicable (${mode})`, async () => {
        const f = await fixture(provider, mode);
        const output = f.shared.outputs.find((value) => value.kind === role)!;
        f.request.task.kind = role;
        if (['solve_preparation', 'solve', 'critique'].includes(role)) {
          f.request.task.runId = randomUUID();
          f.request.task.problemVersionId = randomUUID();
        }
        if (role === 'solve') f.request.task.solveSlotId = randomUUID();
        if ('problemVersionId' in output) f.request.task.problemVersionId = output.problemVersionId;
        if (output.kind === 'critique')
          f.request.task.critiqueTarget = { resultRevisionId: output.resultRevisionId, snapshotId: output.snapshotId };
        f.research.result =
          output.kind === 'solve_preparation'
            ? { ...output, preparedPrompt: 'Synthetic private generated instructions' }
            : output.kind === 'solve'
              ? { ...output, snapshotId: null }
              : output;
        await f.setScenario();
        const prepared = await f.executor.prepare(f.request, signal());
        const outcome = await f.executor.dispatch(prepared, signal());
        const required = ['scout', 'quick_screen', 'novelty'].includes(role);
        assert.equal(
          outcome.failure,
          mode === 'retrieval_started' || (required && mode === 'no_retrieval') ? 'unsupported_capability' : null
        );
        assert.equal(outcome.state, 'returned');
        assert.deepEqual(outcome.research, f.research, 'failed scientific checks still retain the returned research');
        const restarted = new SubscriptionExecutor(f.options);
        assert.deepEqual(await restarted.recoverKnown(prepared), outcome);
        assert.deepEqual(await restarted.dispatch(prepared, signal()), outcome);
        assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
      });
    }
  }
  shard()(`${provider}: unrelated retrieval completion cannot authorize success`, async () => {
    const f = await fixture(provider, 'retrieval_unbound');
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, 'invalid_output');
    assert((await recoverCaptures(f.options.root, prepared))?.length);
  });
}
for (const [provider, mode, failure] of [
  ['anthropic', 'retrieval_error', 'transport'],
  ['anthropic', 'retrieval_conflict', 'invalid_output'],
  ['openai', 'retrieval_pending', 'unsupported_capability'],
] as const) {
  shard()(`${provider}: ${mode} cannot authorize scientific completion`, async () => {
    const f = await fixture(provider, mode);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, failure);
    if (mode !== 'retrieval_conflict') assert.deepEqual(outcome.research, f.research);
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
}

shard()('Anthropic: a completed WebFetch also satisfies native retrieval', async () => {
  const f = await fixture('anthropic', 'retrieval_fetch');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.deepEqual(outcome.observedTools, ['WebFetch']);
});

shard()('connection refusal is transport failure while explicit policy signals remain refusals', () => {
  for (const error of [
    { message: 'tcp connect error: Connection refused (os error 111)' },
    { message: 'connect ECONNREFUSED 127.0.0.1:8080' },
    'API Error: Unable to connect to API (ECONNREFUSED)',
  ])
    assert.equal(classifyFailure(error), 'transport');
  for (const error of ['refusal', { type: 'content_filter' }, { codexErrorInfo: 'cyberPolicy' }])
    assert.equal(classifyFailure(error), 'refusal');
});
// Issue 46 B01: sanitized live Codex rejection (2026-11-06). The error precedes a failed turn/completed.
const codexUsagePolicyError = {
  message:
    'Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt: https://platform.openai.com/docs/guides/reasoning#advice-on-prompting',
  codexErrorInfo: 'other',
  additionalDetails: null,
  misalignment: null,
};
shard()('a provider usage-policy rejection is a refusal, not transport', () => {
  assert.equal(classifyFailure(codexUsagePolicyError), 'refusal');
  assert.equal(classifyFailure({ error: codexUsagePolicyError }), 'refusal');
  assert.equal(classifyFailure({ message: 'Request rejected under our usage policy.' }), 'refusal');
  // Unrelated wording keeps its earlier class.
  assert.equal(classifyFailure({ message: 'usage limit reached' }), 'allowance_exhausted');
  assert.equal(classifyFailure({ message: 'socket hang up' }), 'transport');
});
shard()('Codex: a usage-policy error before a failed turn stops as a refusal without redispatch', async () => {
  const f = await fixture('openai', 'policy_rejection');
  f.scenario.errorBeforeTerminal = codexUsagePolicyError;
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.user = prepared.request.user;
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'refusal');
  assert.equal(outcome.research, null);
  assert.equal(outcome.detail, undefined);
  const before = await f.audit();
  assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
  assert.deepEqual(await f.audit(), before);
});
shard()('Codex: a non-JSON final message is an invalid output that names the rule, not the text', async () => {
  const f = await fixture('openai');
  f.scenario.finalText = 'PRIVATE prose answer without JSON';
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.user = prepared.request.user;
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'invalid_output');
  assert.equal(outcome.detail, 'the final message is not JSON');
  assert(!JSON.stringify(outcome.detail).includes('PRIVATE'));
});
for (const provider of ['openai', 'anthropic'] as const)
  shard()(`${provider}: connection refused cannot become a model rollback`, async () => {
    const f = await fixture(provider, 'connection_refused');
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, 'transport');
    assert.equal(outcome.state, 'unknown');
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
shard()('Codex declared connection-refused retry stays in the same turn', async () => {
  const f = await fixture('openai', 'retry_connection_refused');
  const prepared = await f.executor.prepare(f.request, signal());
  const events: ProviderEvent[] = [];
  const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
    events.push(event);
  });
  assert.equal(outcome.failure, null);
  assert.equal(outcome.state, 'returned');
  assert(events.some((event) => event.kind === 'activity' && event.activity === 'retrying'));
  assert.equal((await f.audit()).filter((row) => row.method === 'turn/start').length, 1);
});

for (const provider of ['openai', 'anthropic'] as const) {
  shard()(`${provider}: missing required retrieval refuses before native probes`, async () => {
    const f = await fixture(provider);
    f.request.task.model.capabilities = f.request.task.model.capabilities.filter((value) => value !== 'retrieval');
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (error: unknown) => error instanceof ProviderError && error.kind === 'unsupported_capability'
    );
    await assert.rejects(f.audit(), { code: 'ENOENT' });
  });
  shard()(
    `${provider}: slow capture fsync after closed pipes preserves completed research`,
    {
      timeout: 10000,
    },
    async (t) => {
      const f = await fixture(provider);
      const prepared = await f.executor.prepare(f.request, signal());
      const original = filesystem.open;
      let delayed = 0;
      filesystem.open = (async (...args: Parameters<typeof original>) => {
        const file = await original(...args);
        if (String(args[0]) === path.join(prepared.directory, 'stdout.ndjson') && args[1] === 'wx') {
          const sync = file.sync.bind(file);
          file.sync = async () => {
            delayed++;
            await new Promise((resolve) => setTimeout(resolve, 1200));
            await sync();
          };
        }
        return file;
      }) as typeof original;
      syncBuiltinESMExports();
      t.after(() => {
        filesystem.open = original;
        syncBuiltinESMExports();
      });
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(delayed, 1);
      assert.equal(outcome.failure, null);
      assert.equal(outcome.state, 'returned');
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    }
  );
}

for (const provider of ['openai', 'anthropic'] as const) {
  for (const calls of [33, 100, 101])
    shard()(`${provider} native permits 100 retrieval calls and stops call 101 (${calls})`, async () => {
      const f = await fixture(provider);
      f.scenario.toolCalls = calls;
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const events: ProviderEvent[] = [];
      const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
        events.push(event);
      });
      assert.equal(outcome.failure, calls > 100 ? 'tool_limit' : null);
      assert.equal(outcome.state, calls > 100 ? 'unknown' : 'returned');
      assert.equal(outcome.observedTools.length, Math.min(calls, 100));
      assert(events.some((event) => event.kind === 'activity' && event.toolCalls === Math.min(calls, 100)));
      assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
      assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    });

  shard()(`${provider} native uses the 90-minute task timer without changing probe or shutdown timers`, async (t) => {
    const f = await fixture(provider, 'hang');
    const { timeoutMs: _fixtureTimeout, ...options } = f.options;
    const executor = new SubscriptionExecutor(options);
    const prepared = await executor.prepare(f.request, signal());
    const schedule = globalThis.setTimeout;
    const deadlines: number[] = [];
    t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
      deadlines.push(ms);
      return schedule(callback, ms === 5_400_000 ? 1000 : ms, ...args);
    });
    const outcome = await executor.dispatch(prepared, signal());
    assert(deadlines.includes(5_400_000));
    assert(!deadlines.includes(1_800_000));
    assert.equal(outcome.failure, 'timeout');
    assert.equal(outcome.state, 'unknown');
    assert.deepEqual(await executor.dispatch(prepared, signal()), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
}

shard()('Claude max-turns exhaustion is distinct from tool-call and output-token limits', async () => {
  const f = await fixture('anthropic', 'turn_limit');
  const prepared = await f.executor.prepare(f.request, signal());
  assert.equal(JSON.parse(prepared.input).nativeControls.at(-1), '101');
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'turn_limit');
  assert.equal(classifyFailure('max_output_tokens'), 'output_limit');
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});

async function profiledFixture(provider: 'openai' | 'anthropic', mode = 'success', timeoutMs = 10000) {
  const f = await fixture(provider, mode, timeoutMs);
  const profiles = await researchProfileFixtures(provider);
  f.request.task = structuredClone(profiles.task);
  f.research.result = structuredClone(f.shared.outputs.find((output) => output.kind === 'novelty')!);
  f.scenario.model = f.request.task.model.modelId;
  f.scenario.claudeVersion = '2.1.293';
  f.scenario.maxToolCalls = 36;
  f.scenario.effort = 'low';
  f.scenario.usageTotals = [{ inputTokens: 50, outputTokens: 20, cachedInputTokens: 0, reasoningOutputTokens: 5 }];
  await f.setScenario();
  return { ...f, profiles };
}

for (const provider of ['openai', 'anthropic'] as const) {
  shard()(`${provider} profiles: complete plan metadata is checked without a thread or inference`, async () => {
    const f = await profiledFixture(provider);
    f.scenario.catalog = f.profiles.workflow.plan
      .roleProfiles!.map((p) => p.model.modelId)
      .filter((id, i, all) => all.indexOf(id) === i)
      .map((model) => ({
        model,
        inputModalities: ['text'],
        supportedReasoningEfforts: ['low', 'high', 'max', 'ultra'].map((reasoningEffort) => ({ reasoningEffort })),
      }));
    await f.setScenario();
    await f.executor.checkProfiles(f.profiles.workflow.plan.roleProfiles!, signal());
    const audit = await f.audit();
    assert(!audit.some((row) => row.kind === 'dispatch' || ['thread/start', 'turn/start'].includes(row.method)));
    assert.deepEqual(await fs.readdir(f.options.root), []);
    if (provider === 'openai') f.scenario.catalog = f.scenario.catalog!.slice(0, 1);
    else f.scenario.versionOutput = 'unrecognized harness';
    await f.setScenario();
    await assert.rejects(
      f.executor.checkProfiles(f.profiles.workflow.plan.roleProfiles!, signal()),
      (error) => error instanceof ProviderError && error.kind === 'unsupported_capability'
    );
    assert(!(await f.audit()).some((row) => row.kind === 'dispatch'));
  });
  for (const role of ['novelty', 'scout', 'solve_preparation', 'solve', 'critique'] as const) {
    shard()(`${provider} profiles: ${role} preserves exact role controls, output and terminal recovery`, async () => {
      const f = await profiledFixture(provider);
      const profile = f.profiles.workflow.plan.roleProfiles!.find((p) => p.role === role)!;
      const output = f.shared.outputs.find((value) => value.kind === role)!;
      Object.assign(f.request.task, { kind: role, profile, model: profile.model });
      if (['solve_preparation', 'solve', 'critique'].includes(role)) f.request.task.runId = randomUUID();
      if (role === 'solve') f.request.task.solveSlotId = randomUUID();
      if ('problemVersionId' in output) f.request.task.problemVersionId = output.problemVersionId;
      else if (role === 'scout') f.request.task.problemVersionId = null;
      if (output.kind === 'critique')
        f.request.task.critiqueTarget = { resultRevisionId: output.resultRevisionId, snapshotId: output.snapshotId };
      f.research.result =
        output.kind === 'solve_preparation'
          ? { ...output, preparedPrompt: 'Synthetic instructions' }
          : output.kind === 'solve'
            ? { ...output, snapshotId: null }
            : output;
      Object.assign(f.scenario, {
        model: profile.model.modelId,
        effort: profile.model.effort,
        maxToolCalls: profile.limits.maxToolCalls,
        repeatCalls: true,
      });
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      assert.deepEqual(JSON.parse(prepared.input).profile, profile);
      const original = await fs.readFile(path.join(prepared.directory, 'prepared.json'));
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, null);
      assert.equal(outcome.state, 'returned');
      assert.deepEqual(outcome.research, f.research);
      assert.equal(outcome.profile!.role, role);
      assert.equal(outcome.profile!.toolCalls, 1, 'duplicate start/completion is one actual call');
      assert.deepEqual(outcome.profile!.retrieval, {
        searchCalls: 1,
        fetchCalls: 0,
        failedSearchCalls: 0,
        failedFetchCalls: 0,
      });
      assert.equal(outcome.reportedUsage!.outputTokens, 20);
      assert.equal(outcome.reportedUsage!.costMicrousd, null, 'native estimate is never a subscription charge');
      assert.equal(outcome.profile!.effective.effort, profile.model.effort);
      f.scenario.codexVersion = '0.999.0';
      f.scenario.claudeVersion = '2.1.999';
      await f.setScenario();
      const before = await f.audit();
      const restarted = new SubscriptionExecutor(f.options);
      assert.deepEqual(await restarted.recoverKnown(prepared), outcome);
      assert.deepEqual(await restarted.dispatch(prepared, signal()), outcome);
      assert.deepEqual(await f.audit(), before);
      assert.deepEqual(await fs.readFile(path.join(prepared.directory, 'prepared.json')), original);
    });
  }
  for (const [action, count, failure] of [
    ['search', 16, null],
    ['search', 17, 'tool_limit'],
    ['fetch', 20, null],
    ['fetch', 21, 'tool_limit'],
  ] as const) {
    shard()(`${provider} profile: ${count} ${action} calls enforce the split boundary`, async () => {
      const f = await profiledFixture(provider);
      f.scenario.actions = Array(count).fill(action);
      f.scenario.repeatCalls = true;
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, failure);
      assert.equal(outcome.profile!.toolCalls, count);
      assert.equal(outcome.profile!.retrieval[action === 'search' ? 'searchCalls' : 'fetchCalls'], count);
      assert.equal(outcome.profile!.termination, failure ? 'tool_budget' : null);
      assert.notEqual(outcome.state, 'rejected_before_execution');
      assert((await recoverCaptures(f.options.root, prepared))!.length > 0);
      assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
      assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    });
  }
  for (const outputTokens of [4096, 4097]) {
    shard()(`${provider} profile: ${outputTokens} reported output tokens is an observed cutoff`, async () => {
      const f = await profiledFixture(provider);
      f.scenario.usageTotals = [{ outputTokens, reasoningOutputTokens: 0 }];
      f.scenario.modelUsage = { [f.scenario.model]: { outputTokens, thinkingTokens: 0 } };
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, outputTokens > 4096 ? 'output_budget' : null);
      assert.equal(outcome.reportedUsage!.outputTokens, outputTokens);
      assert.equal(outcome.reportedUsage!.inputTokens, null);
      assert.equal(outcome.profile!.outputAccounting, provider === 'openai' ? 'unavailable' : 'includes_reasoning');
      assert.equal(outcome.profile!.termination, outputTokens > 4096 ? 'output_budget' : null);
      assert.notEqual(outcome.state, 'rejected_before_execution');
      assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
    });
  }
  for (const mode of ['no_retrieval', 'retrieval_started', 'partial', 'rollback', 'hang']) {
    shard()(`${provider} profile: ${mode} retains failed/unknown evidence without another native attempt`, async () => {
      // The profile deadline also covers the pre-dispatch probes; 3 s (not 600 ms) gives a slow
      // runner a wide margin to reach the hung call before it expires.
      const f = await profiledFixture(provider, mode, mode === 'hang' ? 3000 : 10000);
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(
        outcome.failure,
        ['no_retrieval', 'retrieval_started'].includes(mode)
          ? 'unsupported_capability'
          : mode === 'partial'
            ? 'invalid_output'
            : mode === 'rollback'
              ? 'model_rollback'
              : 'timeout'
      );
      assert.notEqual(outcome.state, 'rejected_before_execution');
      assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
      assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
    });
  }
  shard()(`${provider} profile: absent usage remains unavailable while real retrieval remains counted`, async () => {
    const f = await profiledFixture(provider);
    f.scenario.noUsage = true;
    f.scenario.usageTotals = [];
    delete f.scenario.effort;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.deepEqual(outcome.reportedUsage, {
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      costMicrousd: null,
    });
    assert.equal(outcome.profile!.reasoningTokens, null);
    assert.equal(outcome.profile!.outputAccounting, 'unavailable');
    assert.equal(outcome.profile!.toolCalls, 1);
    assert.equal(outcome.profile!.effective.effort, provider === 'openai' ? 'low' : null);
  });
}

shard()('Codex profile: cumulative reasoning crosses its independent limit and never becomes zero', async () => {
  const f = await profiledFixture('openai');
  f.scenario.usageTotals = [
    { outputTokens: 500, reasoningOutputTokens: 4096 },
    { outputTokens: 600, reasoningOutputTokens: 4097 },
    { outputTokens: 0, reasoningOutputTokens: 0 },
  ];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'reasoning_budget');
  assert.equal(outcome.profile!.reasoningTokens, 4097);
  assert.equal(outcome.reportedUsage!.outputTokens, 600);
});
shard()(
  'Codex profile: repeated cumulative snapshots are not summed and unknown actions stop split accounting',
  async () => {
    const f = await profiledFixture('openai');
    f.scenario.usageTotals = [
      { outputTokens: 3000, reasoningOutputTokens: 1000 },
      { outputTokens: 3000, reasoningOutputTokens: 1000 },
    ];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.reportedUsage!.outputTokens, 3000);
    const unknown = await profiledFixture('openai');
    unknown.scenario.actions = ['unknown'];
    await unknown.setScenario();
    const result = await unknown.executor.dispatch(await unknown.executor.prepare(unknown.request, signal()), signal());
    assert.equal(result.failure, 'unsupported_capability');
    assert.equal(result.profile!.toolCalls, 1);
    assert.equal(result.profile!.retrieval.searchCalls, null);
    assert.equal(result.profile!.retrieval.failedFetchCalls, null);
  }
);
shard()('Claude profile: streamed message usage deduplicates IDs and cannot be erased by final aggregate', async () => {
  const f = await profiledFixture('anthropic');
  f.scenario.streamUsage = [
    { id: 'a', outputTokens: 2000 },
    { id: 'a', outputTokens: 2100 },
    { id: 'b', outputTokens: 2000 },
  ];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'output_budget');
  assert.equal(outcome.reportedUsage!.outputTokens, 4100);
  assert.equal(outcome.profile!.outputAccounting, 'includes_reasoning');
});
shard()(
  'Codex profile: the private usage ledger counts each response once and keeps the thread total beside it',
  async () => {
    const f = await profiledFixture('openai');
    const response = (input: number, output: number) => ({
      inputTokens: input,
      cachedInputTokens: 10,
      cacheWriteInputTokens: 5,
      outputTokens: output,
      reasoningOutputTokens: 2,
      totalTokens: input + output,
    });
    f.scenario.rawResponses = [
      { id: 'resp_1', usage: response(20, 8) },
      { id: 'resp_1', usage: response(20, 8) },
      { id: 'resp_2', usage: response(30, 12) },
    ];
    f.scenario.usageTotals = [{ inputTokens: 50, outputTokens: 20, cachedInputTokens: 20, reasoningOutputTokens: 4 }];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    const ledger = JSON.parse(await fs.readFile(path.join(prepared.directory, 'usage-ledger.json'), 'utf8'));
    assert.equal(ledger.format, 'coldharvest-usage-ledger-v1');
    assert.deepEqual(
      ledger.responses.map((entry: { key: string; duplicates: number }) => [
        entry.key.split(':').at(-1),
        entry.duplicates,
      ]),
      [
        ['resp_1', 1],
        ['resp_2', 0],
      ]
    );
    assert.equal(ledger.totals.input, 50);
    assert.equal(ledger.totals.output, 20);
    assert.equal(ledger.totals.cacheWrite, 10);
    assert.equal(ledger.totals.reasoning, 4);
    assert.equal(ledger.aggregate.source, 'codex_thread_total');
    // The older aggregate shape omits cache writes: that component is unavailable, not a zero difference.
    assert.equal(ledger.difference.cacheWrite, null);
    assert.equal(ledger.difference.input, 0);
    assert.equal(ledger.accounting, 'complete');
    assert.deepEqual(ledger.capture, { complete: true, frames: ledger.capture.frames });
    // Budget enforcement and the transported observation are unchanged by the private ledger.
    assert.equal(outcome.reportedUsage!.outputTokens, 20);
    // The retained spend report is bound to the ledger bytes and the model the harness reported.
    const published = await fs.readFile(path.join(prepared.directory, 'usage-ledger.json'), 'utf8');
    const spend = await fs.readFile(path.join(prepared.directory, 'usage-report.json'), 'utf8');
    const report = JSON.parse(spend);
    assert.equal(report.ledgerSha256, createHash('sha256').update(published).digest('hex'));
    assert.equal(report.kind, 'subscription_api_equivalent');
    assert.equal(report.model, outcome.identity.effectiveModel);
    assert.equal(report.responses, 2);
    // A client that stopped before publishing rebuilds the same bytes when it recovers the known outcome.
    for (const name of ['usage-ledger.json', 'usage-report.json']) await fs.rm(path.join(prepared.directory, name));
    assert((await f.executor.recoverKnown(prepared)) !== null);
    assert.equal(await fs.readFile(path.join(prepared.directory, 'usage-ledger.json'), 'utf8'), published);
    assert.equal(await fs.readFile(path.join(prepared.directory, 'usage-report.json'), 'utf8'), spend);
    // Bare resume/sync settles through receipt recovery directly, without the executor: it rebuilds both too.
    for (const name of ['usage-ledger.json', 'usage-report.json']) await fs.rm(path.join(prepared.directory, name));
    assert((await recoverReceipt(f.options.root, prepared)) !== null);
    assert.equal(await fs.readFile(path.join(prepared.directory, 'usage-ledger.json'), 'utf8'), published);
    assert.equal(await fs.readFile(path.join(prepared.directory, 'usage-report.json'), 'utf8'), spend);
  }
);
shard()('Claude profile: the private usage ledger keys streamed messages by identity', async () => {
  const f = await profiledFixture('anthropic');
  const start = {
    input_tokens: 10,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 20,
    cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 0 },
    output_tokens: 1,
  };
  f.scenario.streamUsage = [
    { id: 'a', outputTokens: 30, startUsage: start },
    { id: 'a', outputTokens: 40, startUsage: start },
    { id: 'b', outputTokens: 50, startUsage: start },
  ];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  await f.executor.dispatch(prepared, signal());
  const ledger = JSON.parse(await fs.readFile(path.join(prepared.directory, 'usage-ledger.json'), 'utf8'));
  const keys = ledger.responses.map((entry: { key: string }) => entry.key);
  assert.deepEqual(keys, ['claude:a', 'claude:b', 'claude:msg_native']);
  assert.equal(ledger.responses[0].usage.output, 40);
  assert.equal(ledger.responses[0].usage.cacheWrite5m, 20);
  // The emulator's final assistant frame carries no usage: never counted as zero.
  assert.equal(ledger.responses[2].complete, false);
  assert.equal(ledger.accounting, 'lower_bound');
  assert.equal(ledger.aggregate.source, 'claude_result');
});
shard()(
  'Claude profile: failed retrieval counts as attempted work and cannot authorize a scientific pass',
  async () => {
    const f = await profiledFixture('anthropic');
    f.scenario.actions = ['search', 'fetch'];
    f.scenario.failedCalls = [0, 1];
    await f.setScenario();
    const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
    assert.equal(outcome.failure, 'transport');
    assert.deepEqual(outcome.profile!.retrieval, {
      searchCalls: 1,
      fetchCalls: 1,
      failedSearchCalls: 1,
      failedFetchCalls: 1,
    });
  }
);
shard()('Claude profile: effective effort mismatch is preserved and fails instead of substituting', async () => {
  const f = await profiledFixture('anthropic');
  f.scenario.effort = 'high';
  await f.setScenario();
  const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
  assert.equal(outcome.failure, 'model_rollback');
  assert.equal(outcome.profile!.effective.effort, 'high');
});

for (const provider of ['openai', 'anthropic'] as const) {
  shard()(`${provider} profile: cancellation retains unknown call and exact profile receipt`, async () => {
    const f = await profiledFixture(provider, 'hang');
    const prepared = await f.executor.prepare(f.request, signal());
    const controller = new AbortController();
    // Cancel once the call is dispatched; a fixed delay races the profile probes on slow runners.
    const cancel = eventually(async () =>
      (await f.audit().catch(() => [])).some((row) => row.kind === 'dispatch')
    ).finally(() => controller.abort());
    const outcome = await f.executor.dispatch(prepared, controller.signal);
    await cancel;
    assert.equal(outcome.failure, 'cancelled');
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.profile!.role, 'novelty');
    assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
  shard()(
    `${provider} profile: screen deadline includes probes but leaves probe/shutdown bounds unchanged`,
    async (t) => {
      const f = await profiledFixture(provider, 'hang');
      const { timeoutMs: _fixtureTimeout, ...options } = f.options;
      const executor = new SubscriptionExecutor(options);
      const prepared = await executor.prepare(f.request, signal());
      const schedule = globalThis.setTimeout;
      const timers: number[] = [];
      t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
        timers.push(ms);
        return schedule(callback, ms > 1_100_000 && ms <= 1_200_000 ? 600 : ms, ...args);
      });
      const outcome = await executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, 'timeout');
      assert.equal(outcome.state, 'unknown');
      assert.equal(outcome.profile!.termination, 'task_timeout');
      assert(timers.some((ms) => ms > 1_100_000 && ms <= 1_200_000));
      assert(timers.includes(15000));
      assert(!timers.includes(5_400_000));
      assert.deepEqual(await executor.recoverKnown(prepared), outcome);
    }
  );
}

shard()(
  'profile terminal recovery rejects changed profile metadata even with a recomputed outcome digest',
  async () => {
    const f = await profiledFixture('openai');
    const prepared = await f.executor.prepare(f.request, signal());
    await f.executor.dispatch(prepared, signal());
    const filename = path.join(prepared.directory, 'outcome.json');
    const original = JSON.parse(await fs.readFile(filename, 'utf8'));
    for (const change of ['digest', 'requested', 'missing']) {
      const record = structuredClone(original);
      if (change === 'digest') record.outcome.profile.profileSha256 = '0'.repeat(64);
      else if (change === 'requested') record.outcome.profile.requested.effort = 'high';
      else delete record.outcome.profile;
      record.outcomeSha256 = digest(canonicalTransportJson(record.outcome));
      await fs.writeFile(filename, canonicalTransportJson(record), { mode: 0o600 });
      await assert.rejects(
        new SubscriptionExecutor(f.options).recoverKnown(prepared),
        (e) => e instanceof ProviderError && e.kind === 'storage'
      );
    }
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  }
);

shard()('Claude profile: missing helper accounting cannot hide a known over-budget aggregate subset', async () => {
  const f = await profiledFixture('anthropic');
  f.scenario.modelUsage = { [f.scenario.model]: { outputTokens: 4097 }, 'synthetic-helper': { inputTokens: 10 } };
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'output_budget');
  assert.equal(outcome.profile!.termination, 'output_budget');
  assert.equal(outcome.reportedUsage!.outputTokens, null, 'a known subset is not a complete measurement');
  assert.equal(outcome.profile!.reasoningTokens, null);
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});

for (const role of ['novelty', 'scout'] as const) {
  for (const pendingActions of ['absent', 'other'] as const) {
    shard()(`Codex profile: ${role} resolves ${pendingActions} pending actions on completion`, async () => {
      const f = await profiledFixture('openai');
      const profile = f.profiles.workflow.plan.roleProfiles!.find((p) => p.role === role)!;
      Object.assign(f.request.task, { kind: role, profile, model: profile.model });
      if (role === 'scout') f.request.task.problemVersionId = null;
      const result = f.shared.outputs.find((p) => p.kind === role)!;
      assert(result.kind === 'novelty' || result.kind === 'scout');
      f.research.result = structuredClone(result);
      Object.assign(f.scenario, {
        model: profile.model.modelId,
        effort: profile.model.effort,
        actions: ['search', 'fetch'],
        pendingActions,
        repeatCalls: true,
      });
      await f.setScenario();
      const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
      assert.equal(outcome.failure, null);
      assert.equal(outcome.state, 'returned');
      assert.equal(outcome.profile!.toolCalls, 2);
      assert.deepEqual(outcome.profile!.retrieval, {
        searchCalls: 1,
        fetchCalls: 1,
        failedSearchCalls: 0,
        failedFetchCalls: 0,
      });
    });
  }
}

shard()('profile budget: pending unclassified retrieval cannot hide a known split overrun', async () => {
  const f = await researchProfileFixtures('openai');
  const budget = new ProfileBudget(f.task.profile!);
  budget.start('pending', null);
  assert.equal(budget.check(), null);
  for (let i = 0; i < 17; i++) budget.start(`search-${i}`, 'search');
  assert.equal(budget.snapshot(null).retrieval.searchCalls, null);
  assert.equal(budget.check(), 'tool_limit');
  assert.equal(budget.snapshot(null).toolCalls, 18);
});

for (const [provider, mode] of [
  ['openai', 'version_hang'],
  ['anthropic', 'version_hang'],
  ['anthropic', 'auth_hang'],
] as const) {
  shard()(`${provider} profile: ${mode} is a known uncalled probe timeout`, async (t) => {
    const f = await profiledFixture(provider);
    const prepared = await f.executor.prepare(f.request, signal());
    f.scenario.mode = mode;
    await f.setScenario();
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms: number, ...args: any[]) =>
      schedule(callback, ms === 15000 ? 300 : ms, ...args)
    );
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, 'timeout');
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.profile!.termination, null);
    assert.equal(outcome.profile!.toolCalls, 0);
    const audit = await f.audit();
    assert(!audit.some((row) => row.kind === 'dispatch' || row.method === 'turn/start'));
    assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
    assert.deepEqual(await f.audit(), audit);
  });
}

for (const outputTokens of [3000, 5000]) {
  shard()(
    `Claude profile: partial final ${outputTokens}-token aggregate never publishes an earlier subtotal`,
    async () => {
      const f = await profiledFixture('anthropic');
      f.scenario.streamUsage = [{ id: 'a', outputTokens: 100 }];
      f.scenario.modelUsage = {
        [f.scenario.model]: { inputTokens: 500, outputTokens, cacheReadInputTokens: 20, thinkingTokens: 10 },
        'synthetic-helper': {},
      };
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, outputTokens > 4096 ? 'output_budget' : null);
      assert.deepEqual(outcome.reportedUsage, unavailableUsage());
      assert.equal(outcome.profile!.reasoningTokens, null);
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    }
  );
}

shard()(
  'profile budget: missing or regressed cumulative counters stay unavailable while lower bounds enforce limits',
  async () => {
    const f = await researchProfileFixtures('openai');
    const budget = new ProfileBudget(f.task.profile!);
    budget.totals({ inputTokens: 100, outputTokens: 200, cachedTokens: 50, costMicrousd: null }, 20, 'unavailable');
    budget.totals(unavailableUsage(), null, 'unavailable');
    assert.deepEqual(budget.usage, unavailableUsage());
    assert.equal(budget.snapshot(null).reasoningTokens, null);
    budget.totals({ inputTokens: 90, outputTokens: 100, cachedTokens: 40, costMicrousd: null }, 10, 'unavailable');
    assert.deepEqual(budget.usage, unavailableUsage());
    assert.equal(budget.snapshot(null).reasoningTokens, null);
    budget.totals(unavailableUsage(), null, 'unavailable', { outputTokens: 5000, reasoningTokens: 0 });
    assert.equal(budget.check(), 'output_budget');
    assert.equal(budget.usage.outputTokens, null);
  }
);

shard()('Codex profile readiness rejects forced search on retrieval-disabled secondary roles', async () => {
  const f = await profiledFixture('openai');
  const profile = structuredClone(f.profiles.workflow.plan.roleProfiles!.find((p) => p.role === 'solve')!);
  profile.model.capabilities = profile.model.capabilities.filter((capability) => capability !== 'retrieval');
  f.scenario.model = profile.model.modelId;
  f.scenario.mode = 'managed_search_forced';
  await f.setScenario();
  await assert.rejects(
    f.executor.checkProfiles([profile], signal()),
    (error) => error instanceof ProviderError && error.kind === 'unsupported_capability'
  );
  assert(!(await f.audit()).some((row) => row.method === 'thread/start' || row.method === 'turn/start'));
});

for (const provider of ['openai', 'anthropic'] as const) {
  shard()(`${provider} profile: negative-zero telemetry persists as ordinary zero and recovers`, async () => {
    const f = await profiledFixture(provider);
    f.scenario.negativeZeroUsage = true;
    f.scenario.usageTotals = [{ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0 }];
    f.scenario.modelUsage = {
      [f.scenario.model]: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, thinkingTokens: 0 },
    };
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.deepEqual(outcome.reportedUsage, { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costMicrousd: null });
    assert.equal(outcome.profile!.reasoningTokens, 0);
    assert.match(await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8'), /"outputTokens":-0/);
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
  });

  for (const disconnected of [false, true]) {
    shard()(
      `${provider} profile: receipt elapsed time freezes before delivery and parsing (disconnected=${disconnected})`,
      async (t) => {
        const f = await profiledFixture(
          provider,
          disconnected ? (provider === 'openai' ? 'received_disconnect' : 'usage_disconnect') : 'success'
        );
        const prepared = await f.executor.prepare(f.request, signal());
        const now = Date.now;
        let offset = 0;
        t.mock.method(Date, 'now', () => now() + offset);
        const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
          if (event.kind === 'identity' && event.identity.requestId !== null) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            offset = 1_300_000;
          }
        });
        assert.equal(outcome.failure, disconnected ? 'transport' : null);
        assert.equal(outcome.profile!.termination, null);
        assert(outcome.profile!.elapsedMs! < 1_200_000);
        assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
      }
    );
  }
}

shard()(
  'profile budget: one frozen elapsed observation is used both at the deadline and after receipt processing',
  async (t) => {
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const f = await researchProfileFixtures('openai');
    const timely = new ProfileBudget(f.task.profile!);
    now = 1_199_999;
    timely.finish();
    now = 1_300_000;
    assert.equal(timely.check(), null);
    assert.equal(timely.snapshot(null).elapsedMs, 1_199_999);
    const late = new ProfileBudget(f.task.profile!, 0);
    late.finish();
    assert.equal(late.check(), 'timeout');
    now = 1_400_000;
    assert.equal(late.snapshot(null).elapsedMs, 1_300_000);
    assert.equal(late.snapshot(null).termination, 'task_timeout');
  }
);

for (const outputTokens of [100, 4097]) {
  shard()(
    `Claude profile: an unmeasured message keeps interrupted ${outputTokens}-token accounting incomplete`,
    async () => {
      const f = await profiledFixture('anthropic', 'usage_disconnect');
      f.scenario.streamUsage = [
        { id: 'unmeasured', omitUsage: true },
        { id: 'measured', outputTokens },
      ];
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, outputTokens > 4096 ? 'output_budget' : 'transport');
      assert.equal(outcome.state, 'unknown');
      assert.deepEqual(outcome.reportedUsage, unavailableUsage());
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    }
  );
}

shard()(
  'Codex profile: a pre-turn task deadline retains the conservative state required by the pinned server',
  async (t) => {
    const f = await profiledFixture('openai');
    const { timeoutMs: _fixtureTimeout, ...options } = f.options;
    const executor = new SubscriptionExecutor(options);
    const prepared = await executor.prepare(f.request, signal());
    f.scenario.mode = 'model_list_hang';
    await f.setScenario();
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms: number, ...args: any[]) =>
      schedule(callback, ms > 1_100_000 && ms <= 1_200_000 ? 300 : ms, ...args)
    );
    const outcome = await executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, 'timeout');
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.profile!.termination, 'task_timeout');
    assert.equal(outcome.profile!.toolCalls, 0);
    assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
    assert.deepEqual(await executor.recoverKnown(prepared), outcome);
  }
);

shard()('profile deadline remains observed when start notification delivery also fails', async (t) => {
  const f = await profiledFixture('openai');
  const prepared = await f.executor.prepare(f.request, signal());
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  const before = await f.audit();
  const outcome = await f.executor.dispatch(prepared, signal(), async () => {
    offset = 1_300_000;
    throw new ProviderError('storage');
  });
  assert.equal(outcome.failure, 'storage');
  assert.equal(outcome.state, 'unknown');
  assert.equal(outcome.profile!.termination, 'task_timeout');
  assert(outcome.profile!.elapsedMs! > 1_200_000);
  assert.deepEqual(await f.audit(), before);
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});

for (const outputTokens of [4096, 4097]) {
  for (const perModel of [false, true]) {
    shard()(
      `Claude profile: final aggregate ${outputTokens} is enforced with incomplete model accounting (${perModel})`,
      async () => {
        const f = await profiledFixture('anthropic');
        f.scenario.noUsage = !perModel;
        f.scenario.modelUsage = { [f.scenario.model]: { inputTokens: 10 }, 'synthetic-helper': {} };
        f.scenario.finalUsage = { input_tokens: 100, output_tokens: outputTokens };
        await f.setScenario();
        const prepared = await f.executor.prepare(f.request, signal());
        const outcome = await f.executor.dispatch(prepared, signal());
        assert.equal(outcome.failure, outputTokens > 4096 ? 'output_budget' : null);
        assert.equal(outcome.reportedUsage!.outputTokens, null, 'overlapping incomplete model totals stay unavailable');
        assert.equal(outcome.profile!.termination, outputTokens > 4096 ? 'output_budget' : null);
        assert.deepEqual(outcome.research, f.research);
        assert(
          (await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8')).includes(
            `"output_tokens":${outputTokens}`
          )
        );
        assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
      }
    );
  }
}

shard()('Claude profile: final aggregate and per-model usage overlap instead of adding', async () => {
  const f = await profiledFixture('anthropic');
  f.scenario.modelUsage = { [f.scenario.model]: { outputTokens: 3000 } };
  f.scenario.finalUsage = { output_tokens: 3000 };
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.reportedUsage!.outputTokens, 3000);
});

for (const outputTokens of [4096, 4097])
  for (const cumulative of [false, true])
    shard()(
      `Claude profile: same-frame structured research survives ${outputTokens} tokens cumulative=${cumulative}`,
      async () => {
        const f = await profiledFixture('anthropic');
        const previousTokens = cumulative ? 2000 : 0;
        f.scenario.streamUsage = cumulative ? [{ id: 'earlier_usage', outputTokens: previousTokens }] : [];
        f.scenario.internalTools = ['StructuredOutput'];
        f.scenario.internalUsage = { input_tokens: 10, output_tokens: outputTokens - previousTokens };
        f.scenario.modelUsage = { [f.scenario.model]: { outputTokens } };
        await f.setScenario();
        const prepared = await f.executor.prepare(f.request, signal());
        const outcome = await f.executor.dispatch(prepared, signal());
        assert.equal(outcome.failure, outputTokens > 4096 ? 'output_budget' : null);
        assert.equal(outcome.profile!.termination, outputTokens > 4096 ? 'output_budget' : null);
        assert.equal(outcome.state, outputTokens > 4096 ? 'unknown' : 'returned');
        assert.deepEqual(outcome.research, f.research);
        const capture = await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8');
        assert(capture.includes('"name":"StructuredOutput"'));
        assert(capture.includes(`"output_tokens":${outputTokens - previousTokens}`));
        const before = await f.audit();
        const restarted = new SubscriptionExecutor(f.options);
        assert.deepEqual(await restarted.recoverKnown(prepared), outcome);
        assert.deepEqual(await restarted.dispatch(prepared, signal()), outcome);
        assert.deepEqual(await f.audit(), before);
        assert.equal(before.filter((row) => row.kind === 'dispatch').length, 1);
      }
    );

for (const internal of ['StructuredOutput', 'EndConversation']) {
  for (const fetchCalls of [19, 20]) {
    shard()(
      `Claude profile: ${internal} counts in the total budget after 16 searches and ${fetchCalls} fetches`,
      async () => {
        const f = await profiledFixture('anthropic');
        f.scenario.actions = [...Array(16).fill('search'), ...Array(fetchCalls).fill('fetch')];
        f.scenario.internalTools = [internal];
        f.scenario.repeatCalls = true;
        await f.setScenario();
        const prepared = await f.executor.prepare(f.request, signal());
        const outcome = await f.executor.dispatch(prepared, signal());
        assert.equal(outcome.failure, fetchCalls === 20 ? 'tool_limit' : null);
        assert.equal(outcome.profile!.toolCalls, 17 + fetchCalls);
        assert.equal(outcome.profile!.retrieval.searchCalls, 16);
        assert.equal(outcome.profile!.retrieval.fetchCalls, fetchCalls);
        assert.equal(outcome.profile!.termination, fetchCalls === 20 ? 'tool_budget' : null);
        assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
        assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
        assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
      }
    );
  }
}

for (const rawFirst of [false, true]) {
  shard()(
    `Codex profile: raw statuses classify failed calls without double counting (rawFirst=${rawFirst})`,
    async () => {
      const f = await profiledFixture('openai');
      f.scenario.actions = ['search', 'fetch', 'search'];
      f.scenario.failedCalls = [0, 1];
      f.scenario.repeatCalls = true;
      f.scenario.rawFirst = rawFirst;
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, null);
      assert.equal(outcome.profile!.toolCalls, 3);
      assert.deepEqual(outcome.profile!.retrieval, {
        searchCalls: 2,
        fetchCalls: 1,
        failedSearchCalls: 1,
        failedFetchCalls: 1,
      });
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    }
  );
}
for (const missing of ['omitRawRetrieval', 'omitRawStatus'] as const) {
  shard()(`Codex profile: ${missing} never fabricates zero failed lookups or a successful screen`, async () => {
    const f = await profiledFixture('openai');
    f.scenario[missing] = true;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, 'unsupported_capability');
    assert.equal(
      outcome.detail,
      `Codex 0.164.0: missing or mismatched ${missing === 'omitRawStatus' ? 'raw retrieval status' : 'completed native retrieval evidence'}`
    );
    assert.equal(outcome.profile!.retrieval.searchCalls, 1);
    assert.equal(outcome.profile!.retrieval.failedSearchCalls, null);
    assert.equal(outcome.profile!.termination, 'unsupported_capability');
    assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  });
}
shard()('Codex profile: failed raw retrieval is retained and cannot establish a successful screen', async () => {
  const f = await profiledFixture('openai');
  f.scenario.failedCalls = [0];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'transport');
  assert.deepEqual(outcome.research, f.research);
  assert.equal(outcome.profile!.retrieval.failedSearchCalls, 1);
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});
shard()('Codex profile: any version passes readiness when every runtime control reads back', async () => {
  const f = await profiledFixture('openai', 'direct_search');
  f.scenario.codexVersion = '0.163.0';
  await f.setScenario();
  await f.executor.checkProfiles([f.request.task.profile!], signal());
  const prepared = await f.executor.prepare(f.request, signal());
  assert.equal(prepared.adapterVersion, '0.163.0');
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'returned');
  assert.equal(outcome.failure, null);
});
shard()(
  'Codex profile: a harness whose experimental schema lacks raw retrieval events stops before any thread',
  async () => {
    const f = await profiledFixture('openai');
    f.scenario.codexVersion = '0.140.0';
    f.scenario.noRawEventSchema = true;
    await f.setScenario();
    for (const attempt of [
      () => f.executor.checkProfiles([f.request.task.profile!], signal()),
      () => f.executor.prepare(f.request, signal()),
    ])
      await assert.rejects(attempt(), (e) => {
        assert(e instanceof ProviderError && e.kind === 'unsupported_capability');
        assert.equal(
          e.detail,
          'Codex 0.140.0: missing or mismatched raw retrieval events in the experimental app-server schema'
        );
        return true;
      });
    assert(!(await f.audit()).some((row) => row.kind === 'rpc' || row.kind === 'dispatch'));
  }
);
shard()('Codex profile: an enabled runtime feature unknown to the harness stops before any thread', async () => {
  const f = await profiledFixture('openai');
  f.scenario.codexVersion = '0.140.0';
  f.scenario.unknownFeatures = ['standalone_web_search'];
  await f.setScenario();
  await assert.rejects(f.executor.prepare(f.request, signal()), (e) => {
    assert(e instanceof ProviderError && e.kind === 'unsupported_capability');
    assert.equal(
      e.detail,
      'Codex 0.140.0: missing or mismatched config control features.standalone_web_search (not a feature of this harness)'
    );
    return true;
  });
  assert(!(await f.audit()).some((row) => row.kind === 'rpc' || row.kind === 'dispatch'));
});
shard()('Codex profile: a harness replaced after preparation is rechecked before its thread starts', async () => {
  const f = await profiledFixture('openai');
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.codexVersion = '0.141.0';
  f.scenario.noRawEventSchema = true;
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(
    outcome.detail,
    'Codex 0.141.0: missing or mismatched raw retrieval events in the experimental app-server schema'
  );
  assert(!(await f.audit()).some((row) => row.kind === 'rpc' && row.method === 'thread/start'));
  assert(!(await f.audit()).some((row) => row.kind === 'dispatch'));
});
shard()('Codex: the version reported by the running app-server is the executed harness version', async () => {
  const f = await fixture('openai');
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.initializeVersion = '0.166.0';
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'returned');
  assert.equal(outcome.harnessVersion, '0.166.0');
  const harness = await harnessRecord(prepared.directory);
  assert.deepEqual([harness.version, harness.initializedVersion], ['0.164.0', '0.166.0']);
});
shard()('Claude: every launch flag is either listed by --help or a documented hidden flag', async () => {
  const f = await fixture('anthropic');
  const prepared = await f.executor.prepare(f.request, signal());
  const flags = claudeArgs(prepared).filter((arg) => /^--[a-z]/i.test(arg));
  for (const flag of flags)
    assert(
      (CLAUDE_HELP_FLAGS as readonly string[]).includes(flag) ||
        (CLAUDE_HIDDEN_FLAGS as readonly string[]).includes(flag),
      flag
    );
});
shard()('Claude: a launch flag missing from --help is named before authentication or input', async () => {
  const f = await fixture('anthropic');
  f.scenario.claudeVersion = '2.0.9';
  f.scenario.missingHelpFlags = ['--no-chrome'];
  await f.setScenario();
  await assert.rejects(f.executor.prepare(f.request, signal()), (e) => {
    assert(e instanceof ProviderError && e.kind === 'unsupported_capability');
    assert.equal(e.detail, 'Claude Code 2.0.9: missing or mismatched print-mode launch flag --no-chrome');
    return true;
  });
  assert(!(await f.audit()).some((row) => row.args?.includes('auth') || row.kind === 'dispatch'));
});
shard()('Claude: a CLI exiting after input without init stays uncertain and is never redispatched', async () => {
  const f = await fixture('anthropic');
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.mode = 'launch_rejected';
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  // Missing frames are not affirmative evidence that no provider call occurred.
  assert.equal(outcome.state, 'unknown');
  assert.notEqual(outcome.failure, null);
  assert.equal((await f.audit()).filter((row) => row.kind === 'launch_rejected').length, 1);
  assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
  assert.equal((await f.audit()).filter((row) => row.kind === 'launch_rejected').length, 1);
});
shard()('Codex: an unprofiled task also requires its enabled base features to be known', async () => {
  const f = await fixture('openai');
  f.scenario.codexVersion = '0.139.0';
  f.scenario.unknownFeatures = ['skip_host_skill_discovery'];
  await f.setScenario();
  await assert.rejects(f.executor.prepare(f.request, signal()), (e) => {
    assert(e instanceof ProviderError && e.kind === 'unsupported_capability');
    assert.equal(
      e.detail,
      'Codex 0.139.0: missing or mismatched config control features.skip_host_skill_discovery (not a feature of this harness)'
    );
    return true;
  });
  assert(!(await f.audit()).some((row) => row.kind === 'rpc'));
});
for (const provider of ['openai', 'anthropic'] as const)
  shard()(`${provider}: a failed harness provenance write stops before any input is submitted`, async () => {
    const f = await fixture(provider);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
      if (event.kind === 'harness') {
        await new Promise((resolve) => setTimeout(resolve, 50));
        throw new Error('synthetic journal failure');
      }
    });
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, 'storage');
    assert(!(await f.audit()).some((row) => row.kind === 'dispatch'), 'no prompt reached the native harness');
  });
shard()('Claude retains a native deadline that wins during harness event delivery', async (t) => {
  const f = await profiledFixture('anthropic', 'hang', 60000);
  const prepared = await f.executor.prepare(f.request, signal());
  const schedule = globalThis.setTimeout;
  let expireNative: (() => void) | undefined;
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
    if (ms > 50000 && ms <= 60000) expireNative = () => callback(...args);
    return schedule(callback, ms, ...args);
  });
  const delivery = Promise.withResolvers<void>();
  const caller = new AbortController();
  const run = f.executor.dispatch(prepared, caller.signal, async (event) => {
    if (event.kind === 'harness') {
      await delivery.promise;
      throw new ProviderError('storage');
    }
  });
  try {
    await eventually(
      async () =>
        !!expireNative && (await f.audit()).some((row) => row.kind === 'launch' && row.args.includes('--print'))
    );
    expireNative!();
    delivery.resolve();
    const result = await run;
    assert.equal(result.failure, 'timeout');
    assert.equal(result.profile?.termination, 'task_timeout');
    assert.ok(!(await f.audit()).some((row) => row.kind === 'dispatch'));
  } finally {
    delivery.resolve();
    caller.abort();
    await run;
  }
});

shard()('Codex: a dispatch-time capability failure names the running app-server version', async () => {
  const f = await fixture('openai');
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.mode = 'startup_capability';
  f.scenario.initializeVersion = '0.166.0';
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'unsupported_capability');
  assert.equal(outcome.detail, 'Codex 0.166.0: missing or mismatched thread sandbox/approval/instruction echo');
});
shard()('Codex: a host request refused during a pending RPC keeps its named detail', async () => {
  const f = await fixture('openai', 'host_request_pending');
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.mode = 'host_request_pending';
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'unsupported_capability');
  assert.equal(
    outcome.detail,
    'Codex 0.164.0: missing or mismatched host-free execution (app-server request; see private capture)'
  );
});

shard()('Codex profile: a missing runtime control is named with the observed version before any thread', async () => {
  const f = await profiledFixture('openai');
  f.scenario.codexVersion = '0.163.0';
  f.scenario.missingControls = ['features.standalone_web_search'];
  await f.setScenario();
  for (const attempt of [
    () => f.executor.checkProfiles([f.request.task.profile!], signal()),
    () => f.executor.prepare(f.request, signal()),
  ])
    await assert.rejects(attempt(), (e) => {
      assert(e instanceof ProviderError && e.kind === 'unsupported_capability');
      assert.equal(e.detail, 'Codex 0.163.0: missing or mismatched config control features.standalone_web_search');
      return true;
    });
  assert(!(await f.audit()).some((row) => row.method === 'thread/start' || row.kind === 'dispatch'));
});
shard()(
  'Codex profile: a harness rejecting raw retrieval events stops before the turn; resume does not redispatch',
  async () => {
    const f = await profiledFixture('openai');
    f.scenario.codexVersion = '0.165.0';
    f.scenario.rejectRawEvents = true;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, 'unsupported_capability');
    assert.equal(outcome.detail, 'Codex 0.165.0: missing or mismatched app-server thread/start parameters');
    assert.equal((await harnessRecord(prepared.directory)).version, '0.165.0');
    const audit = await f.audit();
    assert(!audit.some((row) => row.method === 'turn/start' || row.kind === 'dispatch'));
    // A restarted executor recovers the durable rejection; it never launches the task again.
    const restarted = new SubscriptionExecutor(f.options);
    assert.deepEqual(await restarted.dispatch(prepared, signal()), outcome);
    assert.deepEqual(await f.audit(), audit);
  }
);
shard()('Claude profile: Haiku readiness on an older harness is not gated by version', async () => {
  const f = await profiledFixture('anthropic');
  f.scenario.claudeVersion = '2.1.284';
  await f.setScenario();
  await f.executor.checkProfiles([f.request.task.profile!], signal());
  const prepared = await f.executor.prepare(f.request, signal());
  assert.equal(prepared.adapterVersion, '2.1.284');
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'returned');
  assert.equal((await harnessRecord(prepared.directory)).version, '2.1.284');
});

for (const provider of ['openai', 'anthropic'] as const) {
  for (const [label, effort] of [
    ['empty', ''],
    ['overlong', 'x'.repeat(201)],
    ['blank', ' \n'],
    ['object', {}],
  ] as const) {
    shard()(`${provider} profile: malformed ${label} effort retains a recoverable failure`, async () => {
      const f = await profiledFixture(provider);
      if (provider === 'openai') f.scenario.threadEffort = effort;
      else (f.scenario as any).effort = effort;
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, 'invalid_output');
      assert.equal(outcome.identity.effectiveEffort, null);
      assert.equal(outcome.profile!.effective.effort, null);
      assert((await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8')).length > 0);
      const before = await f.audit();
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
      assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
      assert.deepEqual(await f.audit(), before);
    });
  }
}

for (const stage of ['starting', 'identity'] as const) {
  shard()(`Codex profile: simultaneous capability and deadline failure at ${stage} remains deliverable`, async (t) => {
    const f = await profiledFixture('openai', stage === 'identity' ? 'startup_capability' : 'success');
    const prepared = await f.executor.prepare(f.request, signal());
    const now = Date.now;
    let offset = 0;
    t.mock.method(Date, 'now', () => now() + offset);
    const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
      if (
        (stage === 'starting' && event.kind === 'activity' && event.activity === 'starting') ||
        (stage === 'identity' && event.kind === 'identity')
      ) {
        offset = 1_300_000;
        if (stage === 'starting') throw new ProviderError('unsupported_capability');
      }
    });
    assert.equal(outcome.failure, 'unsupported_capability');
    assert.equal(outcome.profile!.termination, 'unsupported_capability');
    assert(outcome.profile!.elapsedMs! > 1_200_000);
    assert.equal(outcome.state, 'unknown');
    assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });
}

for (const profile of [false, true]) {
  shard()(`Codex raw retrieval opt-ins match the retained input (profile=${profile})`, async () => {
    const f = profile ? await profiledFixture('openai') : await fixture('openai');
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    const rows = await f.audit();
    assert(
      rows
        .filter((row) => row.method === 'initialize')
        .every((row) => row.params.capabilities.experimentalApi === profile)
    );
    assert.equal(
      rows.find((row) => row.method === 'thread/start').params.experimentalRawEvents,
      profile ? true : undefined
    );
    const input = JSON.parse(prepared.input);
    assert.equal(input.experimentalApi, profile ? true : undefined);
    assert.equal(input.experimentalRawEvents, profile ? true : undefined);
    const raw = await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8');
    assert.equal(raw.includes('rawResponseItem/completed'), profile);
  });
}

for (const mode of ['managed_approval_forced', 'managed_mcp_forced', 'managed_plugin_forced']) {
  for (const retrieval of [false, true]) {
    shard()(`Codex profile readiness checks effective dispatch controls: ${mode}, retrieval=${retrieval}`, async () => {
      const f = await profiledFixture('openai', mode);
      const profile = structuredClone(
        f.profiles.workflow.plan.roleProfiles!.find((profile) => profile.role === 'solve')!
      );
      if (!retrieval)
        profile.model.capabilities = profile.model.capabilities.filter((capability) => capability !== 'retrieval');
      f.scenario.model = profile.model.modelId;
      await f.setScenario();
      await assert.rejects(
        f.executor.checkProfiles([profile], signal()),
        (error) => error instanceof ProviderError && error.kind === 'unsupported_capability'
      );
      const rows = await f.audit();
      assert.equal(rows.filter((row) => row.method === 'config/read').length, 2);
      assert(!rows.some((row) => row.kind === 'dispatch' || ['thread/start', 'turn/start'].includes(row.method)));
      assert.deepEqual(await fs.readdir(f.options.root), []);
    });
  }
}

shard()(
  "first OpenAI readiness verifies Luna/low and the Astra/max models' metadata without starting a thread or turn",
  async () => {
    const { openaiReadiness } = await import('../scripts/openai-readiness.mts');
    const f = await profiledFixture('openai');
    (f.scenario as any).catalog = ['gpt-6-luna', 'gpt-6-astra', 'gpt-6.3-astra'].map((model) => ({
      model,
      inputModalities: ['text'],
      supportedReasoningEfforts: ['low', 'max'].map((reasoningEffort) => ({ reasoningEffort })),
    }));
    await f.setScenario();
    const receipt = await openaiReadiness(path.join(f.root, 'readiness'), signal(), {
      binary: f.options.binaries!.codex,
      env: f.options.env,
    });
    assert.equal(receipt.inferenceRequests, 0);
    assert.deepEqual(
      receipt.checked.map((row) => [row.modelId, row.effort, row.retrievalRuntime]),
      [
        ['gpt-6-luna', 'low', 'codex-direct-web-v0.164.0'],
        ['gpt-6-astra', 'max', 'codex-direct-web-v0.164.0'],
        ['gpt-6.3-astra', 'max', 'codex-builtin-web-item-v0.172.0'],
      ]
    );
    assert(
      !(await f.audit()).some((row) => row.kind === 'dispatch' || ['thread/start', 'turn/start'].includes(row.method))
    );
    await assert.rejects(
      openaiReadiness(path.join(f.root, 'readiness'), signal(), {
        binary: f.options.binaries!.codex,
        env: f.options.env,
      })
    );
  }
);

/** A profiled OpenAI fixture on another model: the task, its profile and the emulator's catalog all name it. */
async function profiledOn(modelId: string, mode = 'success') {
  const f = await profiledFixture('openai', mode);
  f.request.task.model.modelId = modelId;
  f.request.task.profile!.model.modelId = modelId;
  f.scenario.model = modelId;
  await f.setScenario();
  return f;
}
const rpcParams = async (f: Awaited<ReturnType<typeof profiledFixture>>, method: string) =>
  (await f.audit()).filter((row) => row.kind === 'rpc' && row.method === method).map((row) => row.params);

for (const model of ['gpt-6.2-astra', 'gpt-6.3-astra'])
  shard()(`Codex built-in web (#42): ${model} keeps its own search and counts searches and page reads`, async () => {
    const f = await profiledOn(model);
    // The built-in search reports an unclassified start, then the category with the raw status at completion.
    f.scenario.actions = ['search', 'fetch', 'search'];
    f.scenario.pendingActions = 'other';
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    assert.equal(JSON.parse(prepared.input).retrievalObservation, 'codex-builtin-web-item-v0.172.0');
    assert.equal(prepared.controls['features.standalone_web_search'], false);
    assert.equal(prepared.controls.developer_instructions, codexBuiltInWebInstructions);
    assert(hasCodexRuntimeControls(prepared.controls, model));
    assert(!hasCodexRuntimeControls(prepared.controls, 'gpt-6-astra'), 'the other surface is never accepted');
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.state, 'returned');
    assert.deepEqual(outcome.profile!.retrieval, {
      searchCalls: 2,
      fetchCalls: 1,
      failedSearchCalls: 0,
      failedFetchCalls: 0,
    });
    const [thread] = await rpcParams(f, 'thread/start');
    assert.equal(thread.developerInstructions, codexBuiltInWebInstructions);
    const launch = (await f.audit()).filter((row) => row.kind === 'launch').at(-1);
    assert(launch.args.includes('features.standalone_web_search=false'));
  });

// #179 W8n: the runtime instructions no longer say the nested code-mode surface is empty (the ColdHarvest tools are
// nested there). An input prepared with the earlier text before an upgrade is launched, read back and started as it
// was prepared.
shard()(
  'Codex runtime instructions (#179 W8n): new inputs get the corrected text; an earlier input keeps its own',
  async () => {
    const fresh = await profiledFixture('openai', 'success');
    const current = await fresh.executor.prepare(fresh.request, signal());
    assert.equal(current.controls.developer_instructions, codexRuntimeInstructions);
    assert.equal((await fresh.executor.dispatch(current, signal())).failure, null);
    assert.equal((await rpcParams(fresh, 'thread/start'))[0].developerInstructions, codexRuntimeInstructions);

    const f = await profiledFixture('openai', 'success');
    const prepared = await f.executor.prepare(f.request, signal());
    // As a client before the change prepared it: its controls, the input derived from them, and the stored record.
    const controls = { ...prepared.controls, developer_instructions: codexRuntimeInstructionsBefore };
    const input = nativeInput(prepared.request, controls, prepared.adapterVersion);
    const earlier = { ...prepared, controls, input, inputSha256: digest(input) };
    assert.notEqual(input, prepared.input);
    assert(hasCodexRuntimeControls(earlier.controls, f.request.task.model.modelId));
    await fs.writeFile(path.join(prepared.directory, 'prepared.json'), canonicalTransportJson(earlier));
    const outcome = await f.executor.dispatch(earlier, signal());
    assert.equal(outcome.failure, null, JSON.stringify(outcome).slice(0, 600));
    assert.equal(outcome.state, 'returned');
    const [thread] = await rpcParams(f, 'thread/start');
    assert.equal(thread.developerInstructions, codexRuntimeInstructionsBefore);
  }
);

shard()('Codex built-in web (#42): nested code-mode searches count by their completed action and results', async () => {
  const f = await profiledOn('gpt-6.2-astra', 'builtin_nested');
  f.scenario.actions = ['search', 'fetch', 'search'];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  assert.equal(JSON.parse(prepared.input).retrievalObservation, 'codex-builtin-web-item-v0.172.0');
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.deepEqual(outcome.profile!.retrieval, {
    searchCalls: 2,
    fetchCalls: 1,
    failedSearchCalls: 0,
    failedFetchCalls: 0,
  });
});

shard()(
  'Codex built-in web (#42): a completion without results is a failed call, never retrieval evidence',
  async () => {
    const f = await profiledOn('gpt-6.2-astra', 'builtin_nested');
    f.scenario.actions = ['search', 'fetch'];
    f.scenario.failedCalls = [1];
    await f.setScenario();
    const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
    assert.deepEqual(outcome.profile!.retrieval, {
      searchCalls: 1,
      fetchCalls: 1,
      failedSearchCalls: 0,
      failedFetchCalls: 1,
    });
    // Codex 0.172.0 completes a failed request's item too: with every call failed there is no successful evidence.
    const all = await profiledOn('gpt-6.2-astra', 'builtin_nested');
    all.scenario.failedCalls = [0];
    await all.setScenario();
    const failed = await all.executor.dispatch(await all.executor.prepare(all.request, signal()), signal());
    assert.equal(failed.failure, 'transport');
    assert.equal(failed.profile!.retrieval.failedSearchCalls, 1);
  }
);

for (const [name, change, failure] of [
  ['an unknown completed action stays unclassified', { actions: ['literatureSearch'] }, 'unsupported_capability'],
  ['a completion with no start is refused', { skipStarted: true }, 'invalid_output'],
  ['a later raw status that disagrees stops the run', { lateRawStatus: 'failed' }, 'unsupported_capability'],
  ['an earlier raw status that disagrees stops the run', { earlyRawStatus: 'failed' }, 'unsupported_capability'],
  ['a repeated completion that disagrees stops the run', { repeatCompletion: 'failed' }, 'unsupported_capability'],
] as const)
  shard()(`Codex built-in web (#42): ${name}`, async () => {
    const f = await profiledOn('gpt-6.2-astra', 'builtin_nested');
    Object.assign(f.scenario, change);
    await f.setScenario();
    const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
    assert.equal(outcome.failure, failure);
  });

shard()('Codex built-in web (#42): a later raw status or repeated completion that agrees changes nothing', async () => {
  const f = await profiledOn('gpt-6.2-astra', 'builtin_nested');
  f.scenario.lateRawStatus = 'completed';
  f.scenario.repeatCompletion = 'succeeded';
  await f.setScenario();
  const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.profile!.retrieval.searchCalls, 1);
});

/** A recorded gpt-6.2-astra turn (a shape-only fixture), replayed through the real adapter on the emulator. */
async function replayed62(fixture: string, model = 'gpt-6.2-astra') {
  const f = await profiledOn(model);
  const shaped = JSON.parse(
    zlib.gunzipSync(await fs.readFile(new URL(`./fixtures/streams/${fixture}`, import.meta.url))).toString()
  );
  const file = path.join(f.root, 'replay.ndjson');
  await fs.writeFile(file, replayLines(shaped, { session: 'unused', model, effort: 'low' }).join('\n'));
  Object.assign(f.scenario, { replayTurnFile: file, replayIds: { threadId: 'id-1', turnId: 'id-2' } });
  await f.setScenario();
  return f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
}

shard()(
  'Codex built-in web (#42): the live gpt-6.2-astra session replays with its search and page read counted',
  async () => {
    // Live, Codex 0.172.0: both calls run inside code mode's exec; no raw web_search_call; the page open is `other`.
    const outcome = await replayed62('builtin-web-62-2026-11-30-a.json.gz');
    // This (go-v1) profile counts every call: the two exec cells and the two searches they ran. A go-v2 launch
    // counts the searches alone, as the live run did (2).
    assert.equal(outcome.profile!.toolCalls, 4);
    assert.deepEqual(outcome.profile!.retrieval, {
      searchCalls: 1,
      fetchCalls: 1,
      failedSearchCalls: 0,
      failedFetchCalls: 0,
    });
    // The live answer was the spike's synthetic prompt's, refused by the output contract, never a capability stop.
    assert.equal(outcome.failure, 'invalid_output');
  }
);

shard()(
  'Codex built-in web (#42): the live reserved web.run refusal replays as a failed turn before any work',
  async () => {
    const outcome = await replayed62('reserved-web-run-62-2026-11-30-a.json.gz');
    // A failed turn before any work: no research and no call. The live run named the cause from the error's text
    // (invalid_request_error), which a shape-only fixture replaces, so the replay settles as an unnamed failure.
    assert.equal(outcome.failure, 'transport');
    assert.equal(outcome.research, null);
    assert.equal(outcome.profile!.toolCalls, 0);
  }
);

shard()(
  'Codex built-in web: gpt-6.3-astra also reserves web.run, and that refusal replays as a failed turn before any work',
  async () => {
    // Live, Codex 0.177.1, 2026-12-11: offered the direct-only `web` namespace, 6.3 drew the same 400 as 6.2.
    const outcome = await replayed62('reserved-web-run-63-2026-12-11-a.json.gz', 'gpt-6.3-astra');
    assert.equal(outcome.failure, 'transport');
    assert.equal(outcome.research, null);
    assert.equal(outcome.profile!.toolCalls, 0);
  }
);

shard()('Codex direct web (#42): other models keep the direct web.run tool; a reserved model refuses it', async () => {
  const f = await profiledOn('gpt-6-astra', 'direct_success');
  const prepared = await f.executor.prepare(f.request, signal());
  assert.equal(JSON.parse(prepared.input).retrievalObservation, 'codex-direct-web-v0.164.0');
  assert.equal(prepared.controls['features.standalone_web_search'], true);
  assert.equal((await f.executor.dispatch(prepared, signal())).failure, null);
  // The live refusal this change avoids: the emulator's reserved model refuses a custom web.run, as the API does.
  const refused = await profiledOn('gpt-6-astra', 'direct_success');
  refused.scenario.reservedWebRunModels = ['gpt-6-astra'];
  await refused.setScenario();
  const outcome = await refused.executor.dispatch(await refused.executor.prepare(refused.request, signal()), signal());
  assert.notEqual(outcome.failure, null);
  assert.equal(outcome.research, null);
});

for (const mode of ['direct_success', 'direct_duplicate']) {
  shard()(`Codex direct web: ${mode} binds raw arguments and reference opens without hosted status`, async () => {
    const f = await profiledFixture('openai', mode);
    f.scenario.directCommands = [
      { search_query: [{ q: 'synthetic one' }, { q: 'synthetic two' }] },
      { open: [{ ref_id: 'turn0search0' }] },
      { find: [{ ref_id: 'turn0search0', pattern: 'synthetic' }] },
      { click: [{ ref_id: 'turn0search0', id: 1 }] },
      { screenshot: [{ ref_id: 'turn0search0', pageno: 0 }] },
    ];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    assert.equal(JSON.parse(prepared.input).retrievalObservation, 'codex-direct-web-v0.164.0');
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'returned');
    assert.equal(outcome.failure, null);
    assert.deepEqual(outcome.research, f.research);
    assert.equal(outcome.profile!.toolCalls, 5);
    assert.deepEqual(outcome.profile!.retrieval, {
      searchCalls: 1,
      fetchCalls: 4,
      failedSearchCalls: 0,
      failedFetchCalls: 0,
    });
    const raw = await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8');
    assert(!raw.includes('web_search_call'));
    const before = await f.audit();
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
    assert.deepEqual(await f.audit(), before);
  });
}

for (const mode of ['direct_pending', 'direct_failed', 'direct_forbidden']) {
  shard()(`Codex direct web: ${mode} retains a failed execution without redispatch`, async () => {
    const f = await profiledFixture('openai', mode);
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert(outcome.failure);
    assert.notEqual(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.profile!.retrieval.searchCalls, 1);
    if (mode !== 'direct_forbidden') assert.equal(outcome.profile!.retrieval.failedSearchCalls, null);
    else
      assert.equal(
        outcome.detail,
        'Codex 0.164.0: missing or mismatched native tool surface (unexpected tool; see private capture)'
      );
    const before = await f.audit();
    assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
    assert.deepEqual(await f.audit(), before);
  });
}

for (const commands of [
  { search_query: [{ q: 'synthetic' }], open: [{ ref_id: 'turn0search0' }] },
  { search_query: [{ q: 'synthetic' }], screenshot: [{ ref_id: 'turn0search0', pageno: 0 }] },
  { weather: [{ location: 'synthetic' }] },
]) {
  shard()(
    `Codex direct web refuses unrepresentable command categories: ${Object.keys(commands).join(',')}`,
    async () => {
      const f = await profiledFixture('openai', 'direct_success');
      f.scenario.directCommands = [commands];
      await f.setScenario();
      const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
      assert.equal(outcome.failure, 'unsupported_capability');
      assert.equal(outcome.profile!.toolCalls, 1);
      assert.equal(outcome.profile!.retrieval.searchCalls, null);
      assert.equal(outcome.profile!.retrieval.fetchCalls, null);
    }
  );
}

for (const action of ['search_query', 'open', 'click', 'screenshot'] as const) {
  shard()(`Codex direct web enforces the ${action} ceiling from actual call identities`, async () => {
    const f = await profiledFixture('openai', 'direct_duplicate');
    const kind = action === 'search_query' ? 'search' : 'fetch';
    const count = kind === 'search' ? 17 : 21;
    const commands = {
      search_query: [{ q: 'synthetic' }],
      open: [{ ref_id: 'turn0search0' }],
      click: [{ ref_id: 'turn0search0', id: 1 }],
      screenshot: [{ ref_id: 'turn0search0', pageno: 0 }],
    };
    f.scenario.directCommands = Array.from({ length: count }, () => ({ [action]: commands[action] }));
    await f.setScenario();
    const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
    assert.equal(outcome.failure, 'tool_limit');
    assert.equal(outcome.profile!.termination, 'tool_budget');
    assert.equal(outcome.profile!.retrieval[kind === 'search' ? 'searchCalls' : 'fetchCalls'], count);
    assert.equal(outcome.profile!.toolCalls, count);
  });
}

for (const mode of [
  'managed_agents_forced',
  'managed_nested_web_forced',
  'managed_input_forced',
  'runtime_origin_missing',
]) {
  shard()(`Codex direct web readiness catches ${mode} before inference`, async () => {
    const f = await profiledFixture('openai', mode);
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      (error: unknown) => error instanceof ProviderError && error.kind === 'unsupported_capability'
    );
    assert(!(await f.audit()).some((row) => ['thread/start', 'turn/start'].includes(row.method)));
  });
}

shard()(
  'old profiled Codex input is retained and rejected before dispatch rather than silently changing its controls',
  async () => {
    const f = await profiledFixture('openai');
    const prepared = await f.executor.prepare(f.request, signal());
    const controls = Object.fromEntries(
      Object.entries(prepared.controls).filter(([key]) => !(key in codexRuntimeControls))
    );
    const inputObject = JSON.parse(prepared.input);
    inputObject.controls = controls;
    inputObject.nativeControls = codexArgs(controls, f.request.task.model.capabilities.includes('retrieval'));
    inputObject.retrievalObservation = 'codex-raw-response-item-v0.164.0';
    const input = canonicalTransportJson(inputObject);
    const old = { ...prepared, controls, input, inputSha256: digest(input) };
    await fs.writeFile(path.join(old.directory, 'prepared.json'), canonicalTransportJson(old));
    const bytes = await fs.readFile(path.join(old.directory, 'prepared.json'));
    const before = await f.audit();
    const outcome = await f.executor.dispatch(old, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, 'unsupported_capability');
    assert.deepEqual(await f.audit(), before);
    assert.deepEqual(await fs.readFile(path.join(old.directory, 'prepared.json')), bytes);
    assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(old), outcome);
  }
);

// #15 C03: a computation-enabled go-v1.4 solve runs Codex commands in its own sandboxed scratch. Native
// computation requires a supported native sandbox (covered in next-contract).
const solveHost = { skip: !supportsNativeComputation() && 'native computation unavailable' };
// The live- and incomplete-inventory cases build thousands of files and directories at once; the cases with a 2.5 s
// deadline run beside them could see that load overrun their deadline before the first command (macOS, 3 cores). One
// shard runs them apart.
const burstApart = 'inventory burst and short deadlines';
/**
 * macOS CI (#148): a fixture's whole budget, armed as its native task deadline and held there (see `heldDeadline`).
 * A short real deadline raced a slow runner's start-up: it could expire before the fixture's command ran, which the
 * product correctly reports as rejected before execution.
 */
const heldTimeoutMs = 60_000;
/**
 * Holds every timer armed for what remains of the fixture's budget, the native task deadline among them, until the test
 * fires it with `expire()` once the fixture's command is running. The adapters arm the deadline with the budget left
 * after readiness, so any delay above the 15-second probe and drain bounds counts (panel macci-r1). The real timers
 * stay armed and are cleared as the product clears them; every other timer runs as it would.
 */
function heldDeadline(t: TestContext, timeoutMs = heldTimeoutMs) {
  const schedule = globalThis.setTimeout;
  const unschedule = globalThis.clearTimeout;
  const held = new Map<unknown, () => void>();
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
    const timer = schedule(callback, ms, ...args);
    if (ms > 15_000 && ms <= timeoutMs) held.set(timer, () => callback(...args));
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', (timer: Parameters<typeof clearTimeout>[0]) => {
    held.delete(timer);
    unschedule(timer);
  });
  return {
    get armed() {
      return held.size;
    },
    expire() {
      assert(held.size, 'the native task deadline is armed');
      for (const [timer, fire] of [...held]) {
        held.delete(timer);
        unschedule(timer as Parameters<typeof clearTimeout>[0]);
        fire();
      }
    },
  };
}
/**
 * A dispatch whose live progress says when the adapter has counted a started command: the count is taken in the same
 * synchronous step that records the command, so the command is in the computation record from then on.
 */
function dispatchUntilCommand(f: { executor: SubscriptionExecutor }, prepared: PreparedExecution) {
  const started = Promise.withResolvers<void>();
  const caller = new AbortController();
  const run = f.executor.dispatch(prepared, caller.signal, async (event: ProviderEvent) => {
    if (event.kind === 'progress' && event.progress.commands > 0) started.resolve();
  });
  return {
    run,
    /** A test that stops early still ends its dispatch before the fixture's folders are removed (panel macci-r1). */
    async settle() {
      caller.abort();
      await run.catch(() => {});
    },
    started: Promise.race([
      started.promise,
      run.then((outcome) => {
        throw new Error(
          `The dispatch ended before its command started: ${JSON.stringify([outcome.state, outcome.failure])}`
        );
      }),
    ]),
  };
}
async function computationFixture(provider: 'openai' | 'anthropic' = 'openai', mode = 'success', timeoutMs = 10000) {
  const f = await profiledFixture(provider, mode, timeoutMs);
  const next = await researchNextFixtures('on');
  const task = structuredClone(next.solving.tasks.find((value) => value.model.provider === provider)!);
  const output = f.shared.outputs.find((value) => value.kind === 'solve')!;
  if (output.kind !== 'solve') throw new Error('Expected solve fixture');
  task.problemVersionId = output.problemVersionId;
  f.request.task = task;
  f.research.result = { ...output, snapshotId: null };
  Object.assign(f.scenario, {
    model: task.model.modelId,
    effort: task.model.effort,
    maxToolCalls: task.profile!.limits.maxToolCalls,
    execCommands: [
      { write: 'result.txt', running: true, output: 'partial\n' },
      { name: 'write_stdin', arguments: { session_id: 7, chars: '' }, output: 'done\n' },
    ],
  });
  await f.setScenario();
  const scratch = path.join(f.root, 'scratch', f.request.executionId);
  return { ...f, next, scratch };
}
shard()(
  'Codex built-in web (#42): a gpt-6.2-astra computation solve keeps only functions direct and searches built in',
  solveHost,
  async () => {
    const f = await computationFixture('openai', 'builtin_nested');
    f.request.task.model.modelId = 'gpt-6.2-astra';
    f.request.task.profile!.model.modelId = 'gpt-6.2-astra';
    f.scenario.model = 'gpt-6.2-astra';
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    assert(hasCodexComputationControls(prepared.controls, 'gpt-6.2-astra'));
    assert(!hasCodexComputationControls(prepared.controls, 'gpt-6-astra'));
    assert.deepEqual(prepared.controls['features.code_mode.direct_only_tool_namespaces'], ['functions']);
    assert.equal(prepared.controls.developer_instructions, codexBuiltInWebComputationInstructions);
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.profile!.retrieval.searchCalls, 1);
    const [thread] = await rpcParams(f, 'thread/start');
    assert.equal(thread.developerInstructions, codexBuiltInWebComputationInstructions);
  }
);

const capabilityDetail = (detail: string) => (error: unknown) =>
  error instanceof ProviderError &&
  error.kind === 'unsupported_capability' &&
  error.detail === `Codex 0.164.0: missing or mismatched ${detail}`;

for (const kind of ['completed', 'started', 'local_shell', 'disconnect'] as const)
  shard()(`Codex computation refuses an uncounted ${kind} command event`, solveHost, async () => {
    const f = await computationFixture();
    f.scenario.execCommands = [];
    f.scenario.uncountedCommand = kind === 'disconnect' ? 'started' : kind;
    if (kind === 'disconnect') f.scenario.mode = 'received_disconnect';
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, kind === 'disconnect' ? 'transport' : 'unsupported_capability');
    assert.equal(outcome.state, 'unknown');
    if (kind !== 'disconnect') assert.match(outcome.detail!, /command execution without supported raw call accounting/);
    assert.equal(outcome.profile!.providerSubmission, 'submitted');
    for (const name of [
      'commands',
      'failedCommands',
      'commandWallMs',
      'maxCommandWallMs',
      'outputBytes',
      'truncatedOutputs',
    ] as const)
      assert.equal(outcome.profile!.computation![name], null, name);
    const saved = await record(prepared.directory);
    assert.equal(saved.captureIncomplete, true);
    assert.equal(saved.commands.length, 0);

    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });

for (const companion of ['before', 'after'] as const)
  shard()(`Codex computation counts a matching ${companion} command companion once`, solveHost, async () => {
    const f = await computationFixture();
    f.scenario.execCommands = [{ companion, arguments: { cmd: 'printf 42' }, output: '42' }];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.state, 'returned');
    assert.equal(outcome.profile!.computation!.commands, 1);
    assert.equal((await record(prepared.directory)).commands.length, 1);
  });

shard()(
  'Codex computation stops a live byte-named scratch overrun and preserves its original bytes',
  {
    skip: process.platform !== 'linux' && 'fixture requires non-UTF-8 filenames',
  },
  async () => {
    const f = await computationFixture('openai', 'exec_hang', 15000);
    f.scenario.execCommands = [{ writeNameHex: 'ff', arguments: { cmd: 'synthetic fixture write' } }];
    (f.request.task.profile as any).computation.limits.scratchBytes = 4;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, 'computation_budget');
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.profile!.computation!.budget, 'scratch_bytes');
    assert(outcome.profile!.computation!.scratchBytes! > 4);
    const saved = await record(prepared.directory);
    assert.equal(saved.omittedFiles.unsafePath, 1);
    const sandbox = JSON.parse(await fs.readFile(path.join(prepared.directory, 'sandbox.json'), 'utf8'));
    const original = Buffer.concat([Buffer.from(sandbox.scratch + '/'), Buffer.from([0xff])]);
    assert.equal(await fs.readFile(original, 'utf8'), 'synthetic byte-named research');
  }
);

shard()(
  'Codex computation solve: sandboxed commands run in a fresh scratch with tokenized input binding',
  solveHost,
  async () => {
    const f = await computationFixture();
    const prepared = await f.executor.prepare(f.request, signal());
    const input = JSON.parse(prepared.input);
    assert.deepEqual(input.localTools, ['native-shell']);
    assert.deepEqual(input.sandbox, {
      harness: 'codex',
      engine: 'codex-permission-profile',
      permissionProfile: 'coldharvest_solve',
      readConfinement: 'deny_list',
      network: 'denied',
      workingDirectory: '<scratch>',
    });
    assert.equal(input.controls['permissions.coldharvest_solve.filesystem']['<scratch>'], 'write');
    // Retrieval in a computation solve uses the same direct web.run surface as other profiled roles.
    assert.equal(input.retrievalObservation, 'codex-direct-web-v0.164.0');
    assert.equal(input.controls['permissions.coldharvest_solve.network.enabled'], false);
    // The acknowledged bytes carry tokens, never this host's paths; readiness left nothing behind.
    assert(!prepared.input.includes(f.root));
    assert(!(await fs.readdir(prepared.directory)).some((name) => name.startsWith('.sandbox-check-')));
    await assert.rejects(fs.stat(f.scratch), { code: 'ENOENT' });

    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.state, 'returned');
    assert.deepEqual(outcome.research, f.research);
    // Commands have their own budget kind: the one native web search is the only tool call.
    assert.equal(outcome.profile!.toolCalls, 1);
    assert.equal(await fs.readFile(path.join(f.scratch, 'result.txt'), 'utf8'), 'synthetic 1\n');
    await assert.rejects(fs.stat(path.join(prepared.directory, 'result.txt')), { code: 'ENOENT' });
    assert.equal((await fs.stat(f.scratch)).mode & 0o777, 0o700);

    const audit = await f.audit();
    const sandboxes = audit.filter((row) => row.kind === 'sandbox');
    assert.equal(sandboxes.length, 2); // readiness at preparation, then again before the thread
    const launched = sandboxes.at(-1)!;
    assert.equal(launched.cwd, f.scratch);
    assert.equal(launched.tmpdir, path.join(f.scratch, 'tmp'));
    for (const denied of [
      f.options.root,
      path.join(f.root, 'scratch'),
      path.join(f.root, '.codex'),
      path.join(f.root, '.ssh'),
    ])
      assert.equal(launched.filesystem[denied], 'deny', denied);
    assert.equal(launched.filesystem[f.scratch], 'write');
    const server = audit.filter((row) => row.kind === 'launch' && row.args[0] === 'app-server').at(-1);
    assert.equal(server.cwd, f.scratch);
    assert.equal(server.tmpdir, path.join(f.scratch, 'tmp'));
    const thread = audit.find((row) => row.method === 'thread/start');
    assert.equal(thread.params.permissions, 'coldharvest_solve');
    assert.equal(thread.params.sandbox, undefined);
    assert.equal(thread.params.cwd, f.scratch);
    assert(
      audit.findIndex((row) => row === launched) < audit.findIndex((row) => row.method === 'thread/start'),
      'sandbox readiness precedes the thread'
    );
    // Terminal recovery is unchanged and never re-creates or reuses the scratch directory.
    const before = await f.audit();
    assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
    assert.deepEqual(await f.audit(), before);
  }
);

for (const [mode, detail] of [
  ['startup_failure', 'native sandbox startup (codex sandbox)'],
  ['evidence_readable', 'sandbox filesystem confinement'],
  ['unconfined', 'sandbox filesystem confinement'],
  ['network', 'sandbox network denial'],
  ['tmp_writable', 'sandbox filesystem confinement'],
  ['no_scratch', 'sandbox write access to the scratch directory'],
  ['foreign_output', 'native sandbox probe output'],
] as const) {
  shard()(`Codex computation: sandbox readiness ${mode} fails closed before any thread`, solveHost, async () => {
    const f = await computationFixture();
    f.scenario.sandboxMode = mode;
    await f.setScenario();
    await assert.rejects(f.executor.prepare(f.request, signal()), capabilityDetail(detail));
    assert(!(await f.audit()).some((row) => ['thread/start', 'turn/start'].includes(row.method)));

    // A harness or host change after preparation is caught again at dispatch: provably uncalled.
    const g = await computationFixture();
    const prepared = await g.executor.prepare(g.request, signal());
    g.scenario.sandboxMode = mode;
    await g.setScenario();
    const outcome = await g.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.failure, 'unsupported_capability');
    assert.equal(outcome.detail, `Codex 0.164.0: missing or mismatched ${detail}`);
    assert(!(await g.audit()).some((row) => ['thread/start', 'turn/start'].includes(row.method)));
    // An unconfined probe's escaped writes never remain beside evidence or other scratch.
    assert.deepEqual(
      (await fs.readdir(prepared.directory)).filter((name) => name.includes('sandbox')),
      ['sandbox.json']
    );
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(prepared.directory, 'sandbox.json'), 'utf8')), {
      executionId: g.request.executionId,
      scratch: g.scratch,
      runtime: null,
    });
    assert.deepEqual(await fs.readdir(path.join(g.root, 'scratch')), [g.request.executionId]);
  });
}

for (const [field, value] of [
  ['activeProfile', { id: ':workspace', extends: null }],
  ['activeProfile', null],
  ['threadSandbox', { type: 'workspaceWrite', writableRoots: [], networkAccess: true }],
  ['threadSandbox', { type: 'dangerFullAccess' }],
] as const) {
  shard()(
    `Codex computation: thread echo ${field}=${JSON.stringify(value)} stops before the turn`,
    solveHost,
    async () => {
      const f = await computationFixture();
      const prepared = await f.executor.prepare(f.request, signal());
      Object.assign(f.scenario, { [field]: value });
      await f.setScenario();
      const outcome = await f.executor.dispatch(prepared, signal());
      // The thread already supplied model/session metadata. Preserve it; the go-v1.4 server
      // cannot accept this whole observation as provably uncalled even though no turn was written.
      assert.equal(outcome.state, 'unknown');
      assert.equal(outcome.profile!.providerSubmission, 'not_submitted');
      assert(outcome.identity.sessionId);
      assert.equal(outcome.detail, 'Codex 0.164.0: missing or mismatched thread sandbox/approval/instruction echo');
      assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
    }
  );
}

for (const [merge, detail] of [
  [
    { filesystemMerge: { '/srv/shared': 'write' } },
    'config control permissions.coldharvest_solve (sandbox permission profile)',
  ],
  [{ filesystemMerge: { '/': 'write' } }, 'config control permissions.coldharvest_solve (sandbox permission profile)'],
  [
    { permissionMerge: { extends: ':workspace' } },
    'config control permissions.coldharvest_solve (sandbox permission profile)',
  ],
  [
    { shellEnvironmentMerge: { set: { API_TOKEN: 'synthetic' } } },
    'config control shell_environment_policy (inherited command variables)',
  ],
  [
    { shellEnvironmentMerge: { experimental_use_profile: true } },
    'config control shell_environment_policy (inherited command variables)',
  ],
  // Issue 28 B04: Codex applies include_only after `set`, which would strip the compile-cache switch.
  [
    { shellEnvironmentMerge: { include_only: ['PATH', 'HOME', 'TMPDIR'] } },
    'config control shell_environment_policy (inherited command variables)',
  ],
] as const) {
  shard()(
    `Codex computation: a participant layer merged into the profile is refused (${JSON.stringify(merge)})`,
    solveHost,
    async () => {
      const f = await computationFixture();
      Object.assign(f.scenario, merge);
      await f.setScenario();
      await assert.rejects(f.executor.prepare(f.request, signal()), capabilityDetail(detail));
      assert(!(await f.audit()).some((row) => row.kind === 'sandbox' || row.method === 'thread/start'));
    }
  );
}

shard()(
  'Codex: command execution outside a computation solve, or an unexpected local tool, stops by name',
  solveHost,
  async () => {
    const f = await profiledFixture('openai');
    f.scenario.execCommands = [{}];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    assert.equal(JSON.parse(prepared.input).sandbox, undefined);
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.failure, 'unsupported_capability');
    assert.equal(outcome.detail, 'Codex 0.164.0: missing or mismatched command execution for this role');
    assert.equal((await f.audit()).find((row) => row.method === 'thread/start').params.sandbox, 'read-only');
    await assert.rejects(fs.stat(path.join(f.root, 'scratch')), { code: 'ENOENT' });

    const g = await computationFixture();
    g.scenario.execCommands = [{ name: 'apply_patch' }];
    await g.setScenario();
    const patched = await g.executor.dispatch(await g.executor.prepare(g.request, signal()), signal());
    assert.equal(patched.state, 'unknown');
    assert.equal(
      patched.detail,
      'Codex 0.164.0: missing or mismatched native tool surface (unexpected tool; see private capture)'
    );
  }
);

shard(burstApart)(
  'Codex computation: a deadline during a running command stops the native group and keeps scratch',
  solveHost,
  async (t) => {
    const f = await computationFixture('openai', 'exec_hang', heldTimeoutMs);
    const prepared = await f.executor.prepare(f.request, signal());
    const deadline = heldDeadline(t);
    const { run, started, settle } = dispatchUntilCommand(f, prepared);
    try {
      // The fixture writes its file, reports the command, then hangs: the deadline arrives while the command runs.
      await started;
      deadline.expire();
      const outcome = await run;
      assert.equal(outcome.state, 'unknown');
      assert.equal(outcome.failure, 'timeout');
      assert.equal(await fs.readFile(path.join(f.scratch, 'result.txt'), 'utf8'), 'synthetic 1\n');
      const launch = (await f.audit()).filter((row) => row.kind === 'launch' && row.args[0] === 'app-server').at(-1);
      await eventually(async () => (await processInfo(launch.pid)) === null);
      assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
    } finally {
      await settle();
    }
  }
);

// #15 C04: Claude Code computation runs Bash in its own sandbox; every other role keeps no Bash.
async function claudeComputationFixture(mode = 'success', timeoutMs = 10000) {
  const f = await computationFixture('anthropic', mode, timeoutMs);
  Object.assign(f.scenario, {
    claudeVersion: '2.1.314',
    bashCommands: [{ write: 'result.txt' }],
    execCommands: undefined,
  });
  await f.setScenario();
  return f;
}
shard()(
  'macOS preserves the outer profile check after an unconfirmed metadata stop',
  {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  },
  async (t) => {
    const f = await computationFixture();
    const readFile = filesystem.readFile;
    let receipts = 0;
    const stub = t.mock.method(filesystem, 'readFile', (...args: Parameters<typeof readFile>) => {
      if (String(args[0]).endsWith('.stopped') && ++receipts === 2)
        return Promise.reject(Object.assign(new Error('unreadable probe receipt'), { code: 'EIO' }));
      return readFile(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.executor.checkProfiles([f.request.task.profile!], signal()), { kind: 'transport' });
      const [root] = (await fs.readdir(f.options.root)).filter((file) => file.startsWith('.profile-check-'));
      assert.ok(root);
      assert.ok((await fs.readdir(path.join(f.options.root, root))).some((file) => file.startsWith('.sandbox-check-')));
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
    }
  }
);

const claudeDetail =
  (detail: string, version = '2.1.314') =>
  (error: unknown) =>
    error instanceof ProviderError &&
    error.kind === 'unsupported_capability' &&
    error.detail === `Claude Code ${version}: missing or mismatched ${detail}`;

shard()(
  'Claude Code computation solve: sandboxed Bash in scratch, short runtime TMPDIR, tokenized binding',
  solveHost,
  async () => {
    const f = await claudeComputationFixture();
    const prepared = await f.executor.prepare(f.request, signal());
    const input = JSON.parse(prepared.input);
    assert.deepEqual(input.localTools, ['native-shell']);
    assert.deepEqual(input.sandbox, {
      harness: 'claude_code',
      engine: 'claude-code-sandbox',
      readConfinement: 'home_denied',
      network: 'denied',
      workingDirectory: '<scratch>',
      temporaryDirectory: '<runtime>',
    });
    const settings = JSON.parse(input.nativeControls[input.nativeControls.indexOf('--settings') + 1]);
    assert.deepEqual(settings.sandbox.filesystem.allowWrite, ['<scratch>', '<runtime>']);
    assert(settings.sandbox.filesystem.denyRead.includes('<home>'));
    assert.equal(input.nativeControls[input.nativeControls.indexOf('--tools') + 1], 'WebSearch,WebFetch,Bash');
    assert(!prepared.input.includes(f.root));
    assert(!(await fs.readdir(prepared.directory)).some((name) => name.startsWith('.sandbox-check-')));

    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.state, 'returned');
    assert.equal(outcome.profile!.toolCalls, 1); // the one native search; Bash is a command, not a tool call
    assert.equal(await fs.readFile(path.join(f.scratch, 'result.txt'), 'utf8'), 'synthetic 1\n');
    const audit = await f.audit();
    const sandboxes = audit.filter((row) => row.kind === 'sandbox');
    assert.equal(sandboxes.length, 2); // startup readiness at preparation, then again before the prompt
    const launched = audit.filter((row) => row.kind === 'launch' && row.args.includes('--system-prompt-file')).at(-1);
    assert.equal(launched.cwd, f.scratch);
    // Turns admit both allowances (100 tool calls, 200 commands); they stay separately accounted.
    assert.equal(launched.args[launched.args.indexOf('--max-turns') + 1], '301');
    assert((await fs.stat(path.join(prepared.directory, 'runtime'))).isDirectory());
    assert.equal(path.dirname(launched.tmpdir), path.dirname(sandboxes.at(-1).tmpdir));
    assert(audit.findIndex((row) => row === sandboxes.at(-1)) < audit.findIndex((row) => row.kind === 'dispatch'));
    // The runtime directory is removed after the run; scratch is retained.
    await assert.rejects(fs.stat(launched.tmpdir), { code: 'ENOENT' });
    assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
  }
);

for (const [mode, detail] of [
  ['unavailable', 'native sandbox prerequisites (sandbox.failIfUnavailable)'],
  ['unrecognized', 'native sandbox startup check (empty-input print run)'],
] as const) {
  shard()(`Claude Code computation: sandbox startup ${mode} fails closed before any input`, solveHost, async () => {
    const f = await claudeComputationFixture();
    f.scenario.sandboxMode = mode;
    await f.setScenario();
    await assert.rejects(f.executor.prepare(f.request, signal()), claudeDetail(detail));
    await assert.rejects(f.executor.checkProfiles([f.request.task.profile!], signal()), claudeDetail(detail));
    const g = await claudeComputationFixture();
    const prepared = await g.executor.prepare(g.request, signal());
    g.scenario.sandboxMode = mode;
    await g.setScenario();
    const events: ProviderEvent[] = [];
    const outcome = await g.executor.dispatch(prepared, signal(), async (event) => {
      events.push(event);
    });
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(outcome.detail, `Claude Code 2.1.314: missing or mismatched ${detail}`);
    assert(!(await g.audit()).some((row) => row.kind === 'dispatch'));
    // Provenance is recorded before the checks that failed (C01-K2).
    assert(events.some((event) => event.kind === 'harness' && event.harness.version === '2.1.314'));
  });
}

shard()(
  'Claude Code computation: a sandbox that fails to start at the first command stops by name',
  solveHost,
  async () => {
    const f = await claudeComputationFixture('bash_sandbox_failure');
    const outcome = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.failure, 'unsupported_capability');
    assert.equal(outcome.detail, 'Claude Code 2.1.314: missing or mismatched native sandbox startup (Claude Code)');
    // A command's own successful output that merely quotes the message is not a sandbox failure.
    const g = await claudeComputationFixture();
    g.scenario.bashCommands = [{ output: 'log: Sandbox is required but failed to initialize (quoted)' }, {}];
    await g.setScenario();
    const quoted = await g.executor.dispatch(await g.executor.prepare(g.request, signal()), signal());
    assert.equal(quoted.failure, null);
    assert.equal(quoted.state, 'returned');
  }
);

shard(burstApart)(
  'Claude Code computation: a deadline during a running command stops the group and keeps scratch',
  solveHost,
  async (t) => {
    const f = await claudeComputationFixture('bash_hang', heldTimeoutMs);
    const prepared = await f.executor.prepare(f.request, signal());
    const deadline = heldDeadline(t);
    const { run, started, settle } = dispatchUntilCommand(f, prepared);
    try {
      await started;
      const launch = (await f.audit())
        .filter((row) => row.kind === 'launch' && row.args.includes('--system-prompt-file'))
        .at(-1);
      // The fixture's last step before it hangs: its command's spool, its own temporary and an outward link are written.
      await eventually(
        async () =>
          !!(await fs.lstat(path.join(launch.tmpdir, `claude-${process.getuid!()}`, 'escape-link')).catch(() => null)),
        60_000
      );
      deadline.expire();
      const outcome = await run;
      assert.equal(outcome.state, 'unknown');
      assert.equal(outcome.failure, 'timeout');
      assert.equal(await fs.readFile(path.join(f.scratch, 'result.txt'), 'utf8'), 'synthetic 1\n');
      await eventually(async () => (await processInfo(launch.pid)) === null);
      // The runtime (the interrupted command's spool and the commands' own temporaries) is copied into the
      // private evidence before it is removed; a link out of the runtime is copied as a link, never followed.
      const kept = path.join(prepared.directory, 'runtime', `claude-${process.getuid!()}`);
      assert.equal(
        await fs.readFile(path.join(kept, 'synthetic-project', 'synthetic-session', 'tasks', 'bash-1.output'), 'utf8'),
        'partial synthetic output\n'
      );
      assert.equal(await fs.readFile(path.join(kept, 'checkpoint.txt'), 'utf8'), 'checkpoint\n');
      assert((await fs.lstat(path.join(kept, 'escape-link'))).isSymbolicLink());
      await assert.rejects(fs.stat(launch.tmpdir), { code: 'ENOENT' });
    } finally {
      await settle();
    }
  }
);

shard()('Claude Code: Bash outside a computation solve, offered or used, stops by name', solveHost, async () => {
  const f = await profiledFixture('anthropic');
  f.scenario.bashCommands = [{}];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  assert.equal(JSON.parse(prepared.input).sandbox, undefined);
  assert(!JSON.parse(prepared.input).nativeControls.join(' ').includes('Bash'));
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'unknown');
  assert.equal(outcome.detail, 'Claude Code 2.1.293: missing or mismatched command execution for this role');
  await assert.rejects(fs.stat(path.join(f.root, 'scratch')), { code: 'ENOENT' });
  const g = await profiledFixture('anthropic', 'bash_unoffered');
  const offered = await g.executor.dispatch(await g.executor.prepare(g.request, signal()), signal());
  assert.equal(offered.detail, 'Claude Code 2.1.293: missing or mismatched init tool inventory');
  // A computation solve that is not actually offered Bash stops instead of running without computation.
  const h = await claudeComputationFixture('bash_withheld');
  const withheld = await h.executor.dispatch(await h.executor.prepare(h.request, signal()), signal());
  assert.equal(withheld.detail, 'Claude Code 2.1.314: missing or mismatched init tool inventory');
});

for (const [role, modelId, effort] of [
  ['novelty', 'claude-haiku-5-5', 'low'],
  ['solve', 'claude-opus-5-5', 'max'],
  ['critique', 'claude-opus-5-5', 'max'],
] as const) {
  shard()(
    `Claude Code ${role} on ${modelId}/${effort}: readiness and dispatch need no version or inference check`,
    solveHost,
    async () => {
      const f = role === 'solve' ? await claudeComputationFixture() : await profiledFixture('anthropic');
      const next = await researchNextFixtures('on');
      const base =
        role === 'novelty'
          ? f.request.task.profile!
          : next.profiles.find((p) => p.role === role && p.model.provider === 'anthropic')!;
      const profile = { ...base, model: { ...base.model, modelId, effort } };
      const output = f.shared.outputs.find((value) => value.kind === role)!;
      Object.assign(f.request.task, { kind: role, profile, model: profile.model });
      if (role === 'critique') f.request.task.runId = randomUUID();
      if ('problemVersionId' in output) f.request.task.problemVersionId = output.problemVersionId;
      if (output.kind === 'critique')
        f.request.task.critiqueTarget = { resultRevisionId: output.resultRevisionId, snapshotId: output.snapshotId };
      if (output.kind === 'solve_preparation') throw new Error('Unexpected preparation fixture');
      f.research.result = output.kind === 'solve' ? { ...output, snapshotId: null } : output;
      Object.assign(f.scenario, { model: modelId, effort, maxToolCalls: profile.limits.maxToolCalls });
      await f.setScenario();
      await f.executor.checkProfiles([profile], signal());
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, null);
      assert.equal(outcome.state, 'returned');
      assert.equal(outcome.identity.effectiveModel, modelId);
      assert.equal(outcome.identity.effectiveEffort, effort);
      const launched = (await f.audit())
        .filter((row) => row.kind === 'launch' && row.args.includes('--system-prompt-file'))
        .at(-1);
      assert.equal(launched.args[launched.args.indexOf('--model') + 1], modelId);
      assert.equal(launched.args[launched.args.indexOf('--effort') + 1], effort);
      assert.equal(launched.args[launched.args.indexOf('--tools') + 1].includes('Bash'), role === 'solve');
    }
  );
}

shard()(
  'Claude Code computation: a malformed command result or an unresolvable layout fails by name',
  solveHost,
  async () => {
    const f = await claudeComputationFixture();
    f.scenario.bashCommands = [{ isError: 'yes' }];
    await f.setScenario();
    const malformed = await f.executor.dispatch(await f.executor.prepare(f.request, signal()), signal());
    assert.equal(malformed.failure, 'invalid_output');
    const g = await claudeComputationFixture();
    const prepared = await g.executor.prepare(g.request, signal());
    const relocated = new SubscriptionExecutor({
      ...g.options,
      env: { ...g.options.env, CODEX_HOME: '/opt/codex[1]' },
    });
    const outcome = await relocated.dispatch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    assert.equal(
      outcome.detail,
      'Claude Code version unavailable: missing or mismatched sandbox path without glob characters'
    );
  }
);

shard()("Claude: a launch flag mentioned only in another option's description is not accepted (C01-K3)", async () => {
  const f = await fixture('anthropic');
  f.scenario.claudeVersion = '2.1.314';
  f.scenario.proseOnlyHelpFlags = ['--settings'];
  await f.setScenario();
  await assert.rejects(f.executor.prepare(f.request, signal()), claudeDetail('print-mode launch flag --settings'));
});

// #15 C05: computation evidence and observed budgets.
async function record(directory: string) {
  return JSON.parse(await fs.readFile(path.join(directory, 'computation.json'), 'utf8'));
}

shard()('Codex go-v1.4 keeps submission evidence after a definite turn/start rejection', solveHost, async () => {
  const f = await computationFixture('openai', 'rpc_reject');
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'unknown');
  assert.equal(outcome.profile!.providerSubmission, 'submitted');
  assert(outcome.profile!.computation);
  assert(outcome.computation);
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
});

shard()('native go-v1.4 keeps elapsed time on a provably uncalled deadline rejection', solveHost, async (t) => {
  const f = await computationFixture();
  const prepared = await f.executor.prepare(f.request, signal());
  const now = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => now() + offset);
  const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
    if (event.kind === 'activity' && event.activity === 'starting')
      offset = f.request.task.profile!.limits.deadlineMs + 1;
  });
  offset = 0;
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(outcome.failure, 'timeout');
  assert.equal(outcome.profile!.providerSubmission, 'not_submitted');
  assert(outcome.profile!.elapsedMs !== null && outcome.profile!.elapsedMs > f.request.task.profile!.limits.deadlineMs);
  assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
});

shard()('Claude computation accounts for and retains command files under TMPDIR', solveHost, async () => {
  const f = await claudeComputationFixture();
  f.scenario.bashCommands = [{ runtimeWrite: 'checkpoint.txt' }];
  (f.request.task.profile as any).computation.limits.scratchBytes = 4;
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, 'computation_budget');
  assert.equal(outcome.profile!.computation!.budget, 'scratch_bytes');
  assert.equal(outcome.profile!.computation!.scratchBytes, Buffer.byteLength('runtime evidence\n'));
  const saved = await record(prepared.directory);
  assert.deepEqual(
    saved.files.map((file: any) => file.path),
    ['runtime/checkpoint.txt']
  );
  assert.equal(
    await fs.readFile(path.join(prepared.directory, 'computation/files/runtime/checkpoint.txt'), 'utf8'),
    'runtime evidence\n'
  );
});

for (const [provider, malformed] of [
  ['openai', 'missing'],
  ['openai', 'invalid_json'],
  ['openai', 'non_object'],
  ['anthropic', 'missing'],
  ['anthropic', 'wrong_type'],
] as const)
  shard()(
    `${provider} computation retains malformed ${malformed} arguments without aborting the turn`,
    solveHost,
    async () => {
      const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
      if (provider === 'openai')
        f.scenario.execCommands = [
          {
            arguments: { command_missing: true },
            ...(malformed === 'invalid_json'
              ? { rawArguments: '{"cmd":' }
              : malformed === 'non_object'
                ? { rawArguments: 'null' }
                : {}),
            rawOutput: 'invalid tool arguments',
          },
          { arguments: { cmd: 'printf kept' }, output: 'kept', write: 'kept.txt' },
        ];
      else
        f.scenario.bashCommands = [
          { input: malformed === 'missing' ? {} : { command: 7 }, output: 'invalid tool arguments', isError: true },
          { command: 'printf kept', output: 'kept', write: 'kept.txt' },
        ];
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.state, 'returned');
      assert.equal(outcome.failure, 'storage');
      assert.deepEqual(outcome.research, f.research);
      const saved = await record(prepared.directory);
      assert.equal(saved.unrepresentableCommands, true);
      assert.equal(saved.commands.length, 2);
      assert.equal(saved.commands[0].command, '');
      assert.equal(saved.commands[0].commandBytes, 0);
      assert.equal(saved.commands[0].output, 'invalid tool arguments');
      assert.equal(saved.commands[1].command, 'printf kept');
      assert.equal(saved.commands[1].output, 'kept');
      const relative = provider === 'openai' ? 'kept.txt' : 'scratch/kept.txt';
      assert.equal(
        await fs.readFile(path.join(prepared.directory, 'computation/files', relative), 'utf8'),
        'synthetic 2\n'
      );
      assert.equal(
        outcome.computation!.recordSha256,
        digest(await fs.readFile(path.join(prepared.directory, 'computation.json')))
      );
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    }
  );

for (const [provider, location] of [
  ['openai', 'scratch'],
  ['anthropic', 'scratch'],
  ['anthropic', 'runtime'],
] as const)
  shard()(`${provider} computation live ${location} overrun stops an unfinished command`, solveHost, async () => {
    const f =
      provider === 'openai'
        ? await computationFixture('openai', 'exec_hang', 15000)
        : await claudeComputationFixture('bash_hang', 15000);
    if (location === 'runtime') f.scenario.bashCommands = [{ runtimeWrite: 'live.txt' }];
    (f.request.task.profile as any).computation.limits.scratchBytes = 4;
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.failure, 'computation_budget');
    assert.equal(outcome.profile!.providerSubmission, 'submitted');
    assert.equal(outcome.profile!.termination, 'computation_budget');
    assert.equal(outcome.profile!.computation!.budget, 'scratch_bytes');
    assert(outcome.profile!.computation!.scratchBytes! > 4);
    const saved = await record(prepared.directory);
    assert.equal(saved.commands.length, 1);
    assert.equal(saved.commands[0].exitCode, null);
    assert.equal(saved.commands[0].durationMs, null);
    const relative =
      location === 'runtime' ? 'runtime/live.txt' : provider === 'openai' ? 'result.txt' : 'scratch/result.txt';
    assert(saved.files.some((file: any) => file.path === relative));
    assert.equal(
      await fs.readFile(path.join(prepared.directory, 'computation/files', relative), 'utf8'),
      location === 'runtime' ? 'runtime evidence\n' : 'synthetic 1\n'
    );
    const launch = (await f.audit())
      .filter(
        (row) =>
          row.kind === 'launch' &&
          (provider === 'openai' ? row.args[0] === 'app-server' : row.args.includes('--system-prompt-file'))
      )
      .at(-1);
    await eventually(async () => (await processInfo(launch.pid)) === null);
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });

for (const provider of ['openai', 'anthropic'] as const) {
  shard()(`${provider} computation persists private-echo decisions before text truncation`, solveHost, async () => {
    const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
    f.request.system = 'Synthetic private prompt '.repeat(500);
    f.scenario.system = f.request.system;
    const command = `echo '${f.request.system}' >/dev/null`;
    if (provider === 'openai') f.scenario.execCommands = [{ arguments: { cmd: command } }];
    else f.scenario.bashCommands = [{ command }];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    const saved = await record(prepared.directory);
    assert.equal(saved.privateEcho, true);
    assert.equal(saved.commands[0].commandTruncated, true);
    assert.equal(
      outcome.computation!.recordSha256,
      digest(await fs.readFile(path.join(prepared.directory, 'computation.json')))
    );
  });
}

for (const provider of ['openai', 'anthropic'] as const)
  for (const fill of ['files', 'directories'] as const)
    shard(burstApart)(`${provider} computation live inventory past its bound stops on ${fill}`, solveHost, async () => {
      const f =
        provider === 'openai'
          ? await computationFixture('openai', 'exec_hang', heldTimeoutMs)
          : await claudeComputationFixture('bash_hang', heldTimeoutMs);
      // Thousands of entries first, then a file that keeps growing beyond the walk's 4,096-entry bound. The entries
      // appear in one rename after submission: made one by one, they race the live monitor, which may correctly
      // stop the process above its file bound before the inventory passes the walk's bound.
      const burst = path.join(f.root, 'computation-burst');
      await fs.mkdir(burst);
      for (let entry = 0; entry < (fill === 'files' ? 5000 : 4100); entry++)
        if (fill === 'files') await fs.writeFile(path.join(burst, `fill-${entry}`), '');
        else await fs.mkdir(path.join(burst, `directory-${entry}`));
      f.scenario.fillScratch = { burst, growBytes: 65536 };
      (f.request.task.profile as any).computation.limits.scratchBytes = 1024 * 1024 * 1024;
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      // macOS CI (#148): said by the outcome, not by a wall clock a slow runner can overrun. The task deadline is a
      // minute out; had it stopped the run, the failure would be `timeout` and the termination `task_timeout`.
      assert.notEqual(outcome.failure, 'timeout', 'stopped by the monitor, not the task deadline');
      assert.notEqual(outcome.profile!.termination, 'task_timeout', 'stopped by the monitor, not the task deadline');
      assert.equal(outcome.state, 'unknown');
      assert.equal(outcome.profile!.providerSubmission, 'submitted');
      if (fill === 'files') {
        // More non-directory entries than maxFiles prove the overrun, however many remain unseen.
        assert.equal(outcome.failure, 'computation_budget');
        assert.equal(outcome.profile!.termination, 'computation_budget');
        assert.equal(outcome.profile!.computation!.budget, 'files');
      } else {
        // Directories prove no produced-file count. Disk use past the bound is unobservable: fail closed.
        assert.equal(outcome.failure, 'storage');
        assert.equal(outcome.profile!.computation!.budget, null);
      }
      const saved = await record(prepared.directory);
      assert.equal(saved.captureIncomplete, true);
      assert.equal(saved.commands.length, 1);
      assert.equal(saved.commands[0].exitCode, null);
      const launch = (await f.audit())
        .filter(
          (row) =>
            row.kind === 'launch' &&
            (provider === 'openai' ? row.args[0] === 'app-server' : row.args.includes('--system-prompt-file'))
        )
        .at(-1);
      await eventually(async () => (await processInfo(launch.pid)) === null);
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    });

for (const provider of ['openai', 'anthropic'] as const)
  shard()(`${provider} computation publishes host paths only as tokens`, solveHost, async () => {
    const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
    const command = 'cd {scratch} && python3 {scratch}/solve.py; pwd; ls {tmpdir}';
    const output =
      'Traceback (most recent call last):\n  File "{scratch}/solve.py", line 1\n' +
      '  File "{home}/.local/lib/python3/site-packages/x.py"\n{scratch}\n{tmpdir}/spool\n';
    if (provider === 'openai')
      f.scenario.execCommands = [
        { arguments: { cmd: command }, output, write: 'solve.py', writeText: "open('{scratch}/data.txt')\n" },
      ];
    else f.scenario.bashCommands = [{ command, output, write: 'solve.py', writeText: "open('{scratch}/data.txt')\n" }];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    const scratch = path.join(f.root, 'scratch', f.request.executionId);
    const runtime =
      provider === 'openai'
        ? path.join(scratch, 'tmp')
        : (await record(prepared.directory)).hostPaths.find((entry: any) => entry.token === '<runtime>').value;
    const evidence = (await readComputationEvidence(prepared.directory, outcome.computation))!;
    // The private record keeps exact host text; only the public derivative is tokenized.
    const saved = evidence.record.commands[0]!;
    assert(saved.command.includes(scratch));
    assert(saved.output.includes(scratch));
    assert(evidence.files.some((file) => file.bytes.includes(scratch)));
    const shown = publicComputation(evidence, provider)!;
    assert(shown);
    const published = [
      shown.commands[0]!.command,
      shown.commands[0]!.output.toString(),
      ...shown.files.map((file) => file.bytes.toString()),
    ];
    for (const text of published)
      for (const host of [scratch, runtime, process.env.HOME!, f.root]) assert(!text.includes(host), text);
    assert.equal(
      shown.commands[0]!.command,
      provider === 'openai'
        ? 'cd <scratch> && python3 <scratch>/solve.py; pwd; ls <scratch>/tmp'
        : 'cd <scratch> && python3 <scratch>/solve.py; pwd; ls <runtime>'
    );
    assert.equal(shown.commands[0]!.commandBytes, Buffer.byteLength(shown.commands[0]!.command));
    assert.equal(shown.commands[0]!.commandSha256, digest(shown.commands[0]!.command));
    assert(shown.commands[0]!.output.toString().includes('File "<scratch>/solve.py"'));
    assert(shown.commands[0]!.output.toString().includes('~/.local/lib/python3/site-packages/x.py'));
    assert(shown.files.some((file) => /^open\('<scratch>\/+data\.txt'\)\n$/.test(file.bytes.toString())));
    for (const [index, file] of shown.files.entries())
      assert.equal(file.bytes.length, evidence.files[index]!.bytes.length);
  });

shard()(
  'Codex computation: commands, outputs and produced files form a bound record and observation',
  solveHost,
  async () => {
    const f = await computationFixture();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'returned');
    const text = await fs.readFile(path.join(prepared.directory, 'computation.json'), 'utf8');
    assert.equal(outcome.computation!.recordSha256, digest(text));
    const saved = JSON.parse(text);
    // write_stdin continues the running session's command: one command, its output in order.
    assert.deepEqual(
      saved.commands.map((command: any) => [
        command.sequence,
        command.command,
        command.cwd,
        command.exitCode,
        command.output,
      ]),
      [[1, 'python3 -c "print(6*7)"', '<scratch>', 0, 'partial\ndone\n']]
    );
    assert.deepEqual(saved.files, [{ path: 'result.txt', sha256: digest('synthetic 1\n'), byteLength: 12 }]);
    assert.equal(
      await fs.readFile(path.join(prepared.directory, 'computation', 'files', 'result.txt'), 'utf8'),
      'synthetic 1\n'
    );
    const observation = profileObservationSchema.parse(outcome.profile);
    assert.equal(observation.providerSubmission, 'submitted');
    assert.equal(observation.termination, null);
    assert.equal(observation.computation!.sandbox.harness, 'codex');
    assert.equal(observation.computation!.sandbox.harnessVersion, '0.164.0');
    assert.equal(observation.computation!.sandbox.readConfinement, 'deny_list');
    assert.deepEqual(
      [
        observation.computation!.commands,
        observation.computation!.producedFiles,
        observation.computation!.scratchBytes,
      ],
      [1, 1, 12]
    );
    // Terminal recovery returns the same bound outcome without touching the record.
    assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
    assert.equal(await fs.readFile(path.join(prepared.directory, 'computation.json'), 'utf8'), text);
  }
);

for (const [limit, value, commands, mode, budgetName] of [
  ['maxCommands', 1, [{}, {}], 'success', 'commands'],
  ['maxFiles', 0, [{ write: 'a.txt' }], 'success', 'files'],
  ['scratchBytes', 4, [{ write: 'a.txt' }], 'success', 'scratch_bytes'],
  ['commandWallMs', 1500, [{ write: 'a.txt', wallSeconds: 2 }], 'success', 'command_wall_time'],
] as const) {
  shard()(
    `Codex computation: an observed ${budgetName} overrun stops as computation_budget with evidence kept`,
    solveHost,
    async () => {
      const f = await computationFixture('openai', mode, 15000);
      (f.request.task.profile as any).computation.limits[limit] = value;
      f.scenario.execCommands = [...commands];
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      // A stop during the run leaves the outcome unknown; an after-the-fact overrun of a completed run is
      // retained as a failed completion, like a token cutoff.
      assert.equal(outcome.state, ['files', 'scratch_bytes'].includes(budgetName) ? 'returned' : 'unknown');
      assert.equal(outcome.failure, 'computation_budget');
      const observation = profileObservationSchema.parse(outcome.profile);
      assert.equal(observation.termination, 'computation_budget');
      assert.equal(observation.computation!.budget, budgetName);
      assert.equal(
        digest(await fs.readFile(path.join(prepared.directory, 'computation.json'), 'utf8')),
        outcome.computation!.recordSha256
      );
      assert((await record(prepared.directory)).commands.length >= 1);
    }
  );
}

shard()(
  'Claude Code computation: Bash commands form a bound record; working directories are unreported',
  solveHost,
  async () => {
    const f = await claudeComputationFixture();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'returned');
    const saved = await record(prepared.directory);
    assert.deepEqual(
      saved.commands.map((command: any) => [command.command, command.cwd, command.exitCode, command.output]),
      [['python3 -c "print(6*7)"', null, null, '42']]
    );
    assert.deepEqual(saved.files.map((file: any) => file.path).sort(), ['scratch/result.txt']);
    const observation = profileObservationSchema.parse(outcome.profile);
    assert.equal(observation.providerSubmission, 'submitted');
    assert.equal(observation.computation!.sandbox.harness, 'claude_code');
    assert.equal(observation.computation!.sandbox.readConfinement, 'home_denied');
  }
);

shard()(
  'a computation solve rejected before execution is provably unsubmitted and carries no computation',
  solveHost,
  async () => {
    const f = await computationFixture();
    const prepared = await f.executor.prepare(f.request, signal());
    f.scenario.sandboxMode = 'network';
    await f.setScenario();
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'rejected_before_execution');
    const observation = profileObservationSchema.parse(outcome.profile);
    assert.equal(observation.providerSubmission, 'not_submitted');
    assert.equal(observation.computation, undefined);
    assert.equal(outcome.computation, undefined);
    await assert.rejects(fs.stat(path.join(prepared.directory, 'computation.json')), { code: 'ENOENT' });
  }
);

shard()('Codex cancellation during sandbox probe cleanup retains an unsubmitted receipt', solveHost, async () => {
  const f = await computationFixture();
  const prepared = await f.executor.prepare(f.request, signal());
  const controller = new AbortController();
  const rm = filesystem.rm;
  let cancelled = false;
  filesystem.rm = async (...args: Parameters<typeof filesystem.rm>) => {
    const result = await rm(...args);
    if (String(args[0]).endsWith('/.coldharvest-sandbox-probe')) {
      cancelled = true;
      controller.abort();
    }
    return result;
  };
  syncBuiltinESMExports();
  let outcome: ExecutionOutcome;
  try {
    outcome = await f.executor.dispatch(prepared, controller.signal);
  } finally {
    filesystem.rm = rm;
    syncBuiltinESMExports();
  }
  assert(cancelled);
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(outcome.failure, 'cancelled');
  assert.equal(outcome.profile!.providerSubmission, 'not_submitted');
  assert.equal(outcome.computation, undefined);
  assert(!(await f.audit()).some((row) => ['thread/start', 'turn/start'].includes(row.method)));
  assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
});

shard(burstApart)(
  'Codex computation: a cutoff during a running command keeps the partial record and produced files',
  solveHost,
  async (t) => {
    const f = await computationFixture('openai', 'exec_hang', heldTimeoutMs);
    f.scenario.execCommands = [{ write: 'result.txt' }];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const deadline = heldDeadline(t);
    const { run, started, settle } = dispatchUntilCommand(f, prepared);
    try {
      // The cutoff comes once the adapter has recorded the running command, so the record must keep it.
      await started;
      deadline.expire();
      const outcome = await run;
      assert.equal(outcome.failure, 'timeout');
      const saved = await record(prepared.directory);
      assert.deepEqual(
        saved.commands.map((command: any) => [command.exitCode, command.durationMs, command.output]),
        [[null, null, '']]
      );
      assert.deepEqual(
        saved.files.map((file: any) => file.path),
        ['result.txt']
      );
    } finally {
      await settle();
    }
  }
);

shard()('Claude Code computation: queued Bash calls do not create a guessed wall-time overrun', solveHost, async () => {
  const f = await claudeComputationFixture();
  (f.request.task.profile as any).computation.limits.commandWallMs = 1500;
  f.scenario.batchedCommands = true;
  f.scenario.bashCommands = [
    { command: 'queued one', delay: 900 },
    { command: 'queued two', delay: 900 },
  ];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.state, 'returned');
  assert.deepEqual(
    (await record(prepared.directory)).commands.map((c: any) => c.durationMs),
    [null, null]
  );
  assert.equal(outcome.profile!.computation!.commandWallMs, null);
  assert.equal(outcome.profile!.computation!.enforcement.commandWallTime, 'unenforced');
});

shard()(
  'Claude Code computation: error-output truncation is reflected in evidence and counters',
  solveHost,
  async () => {
    const f = await claudeComputationFixture();
    f.scenario.bashCommands = [
      { output: 'Exit code 1\nhead\n... [30000 characters truncated] ...\ntail', isError: true },
    ];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    assert.equal(outcome.profile!.computation!.truncatedOutputs, 1);
    const saved = await record(prepared.directory);
    assert.equal(saved.commands[0].truncated, true);
    assert.equal(saved.commands[0].exitCode, 1);
  }
);

shard()(
  'Codex computation: failed receipt persistence retains evidence without permitting redispatch',
  solveHost,
  async () => {
    const f = await computationFixture();
    const prepared = await f.executor.prepare(f.request, signal());
    const original = filesystem.open;
    filesystem.open = async (...args: Parameters<typeof filesystem.open>) => {
      if (args[0] === path.join(prepared.directory, 'outcome.pending'))
        throw Object.assign(new Error('synthetic write failure'), { code: 'EIO' });
      return original(...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.executor.dispatch(prepared, signal()), { kind: 'storage' });
    } finally {
      filesystem.open = original;
      syncBuiltinESMExports();
    }
    const saved = await record(prepared.directory);
    assert(saved.commands.length > 0);
    assert(saved.files.length > 0);
    assert.equal(await f.executor.recoverKnown(prepared), null);
    await assert.rejects(f.executor.dispatch(prepared, signal()), { kind: 'unknown' });
    assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
  }
);

shard()('Codex computation withholds private stdin before input truncation', solveHost, async () => {
  const f = await computationFixture();
  f.request.system = Buffer.from(f.next.instructionsBytes).toString('utf8');
  f.scenario.system = f.request.system;
  const component = f.request.task.solveInput!.components.find((value) => value.kind === 'prepared_prompt')!;
  const secret = Buffer.from(f.request.system)
    .subarray(component.offset, component.offset + component.byteLength)
    .toString('utf8');
  const chars = 'x'.repeat(9000) + secret;
  f.scenario.execCommands = [
    { arguments: { cmd: 'bash' }, running: true, output: '' },
    { name: 'write_stdin', arguments: { session_id: 7, chars }, output: 'ok' },
  ];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  const saved = await record(prepared.directory);
  assert.equal(saved.privateEcho, true);
  assert.equal(saved.commands.length, 2);
  assert.equal(saved.commands[1].commandTruncated, true);
  assert(!saved.commands[1].command.includes(secret));
});

shard()('Codex computation: a failed write_stdin preserves later output and exit status', solveHost, async () => {
  const f = await computationFixture();
  f.scenario.execCommands = [
    { running: true, output: 'part\n' },
    {
      name: 'write_stdin',
      arguments: { session_id: 7, chars: 'input' },
      rawOutput: 'write_stdin failed: stdin is closed for this session\n',
    },
    { name: 'write_stdin', arguments: { session_id: 7, chars: '' }, exitCode: 1, output: 'rest\n' },
  ];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  const saved = await record(prepared.directory);
  assert.equal(saved.commands.length, 2);
  assert.equal(saved.commands[1].command, 'write_stdin {"session_id":"7","chars":"input"}');
  assert.equal(saved.commands[0].exitCode, 1);
  assert.equal(saved.commands[0].output, 'part\nwrite_stdin failed: stdin is closed for this session\nrest\n');
  assert.equal(outcome.profile!.computation!.failedCommands, null);
});

for (const provider of ['openai', 'anthropic'] as const)
  for (const kind of ['seed', 'prepared_prompt'] as const)
    for (const source of ['command', 'output'] as const)
      shard()(
        provider + ' computation withholds a private ' + kind + ' component before truncation in ' + source,
        solveHost,
        async () => {
          const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
          f.request.system = Buffer.from(f.next.instructionsBytes).toString('utf8');
          f.scenario.system = f.request.system;
          const component = f.request.task.solveInput!.components.find((value) => value.kind === kind)!;
          const secret = Buffer.from(f.request.system)
            .subarray(component.offset, component.offset + component.byteLength)
            .toString('utf8');
          assert(!secret.includes(f.request.system));
          const text = 'x'.repeat(9000) + secret;
          if (source === 'output') (f.request.task.profile as any).computation.limits.commandOutputBytes = 32;
          const command = source === 'command' ? text : 'true';
          const output = source === 'output' ? text : 'ok';
          if (provider === 'openai') f.scenario.execCommands = [{ arguments: { cmd: command }, output }];
          else f.scenario.bashCommands = [{ command, output }];
          await f.setScenario();
          const prepared = await f.executor.prepare(f.request, signal());
          const outcome = await f.executor.dispatch(prepared, signal());
          assert.equal(outcome.failure, null);
          const saved = await record(prepared.directory);
          assert.equal(saved.privateEcho, true);
          assert.equal(saved.commands[0][source === 'command' ? 'commandTruncated' : 'truncated'], true);
          assert(!saved.commands[0][source].includes(secret));
        }
      );

shard()('Claude computation retains host-derived spool names only in private evidence', solveHost, async () => {
  const f = await claudeComputationFixture();
  f.scenario.bashCommands = [{ hostSpool: true }];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  const { readComputationEvidence, uploadComputationLog } = await import('../src/workflow/computation-evidence.ts');
  const evidence = (await readComputationEvidence(prepared.directory, outcome.computation))!;
  assert(evidence.files.some((file) => file.path.includes(f.scratch.replaceAll('/', '-'))));
  let log: any;
  const transfer = {
    store: { put: async (bytes: Buffer) => ({ bytes, sha256: digest(bytes), byteLength: bytes.length }) },
    upload: async (_task: string, label: string, retained: any) => {
      if (label.endsWith(':log')) log = JSON.parse(retained.bytes.toString());
      return { id: randomUUID(), sha256: retained.sha256, byteLength: retained.byteLength };
    },
  } as any;
  await uploadComputationLog(
    transfer,
    prepared,
    evidence,
    { kind: 'issued_dispatch', executionId: randomUUID(), dispatchId: randomUUID() },
    signal()
  );
  assert(log.files.every((file: any) => /^runtime\/file-\d+$/.test(file.path)));
  assert(!JSON.stringify(log).includes(f.scratch.replaceAll('/', '-')));
  assert(!JSON.stringify(log).includes(`claude-${process.getuid!()}`));
});

shard()(
  'computation record publication failure preserves files without exposing a partial final record',
  solveHost,
  async () => {
    const f = await computationFixture();
    const prepared = await f.executor.prepare(f.request, signal());
    const original = filesystem.link;
    filesystem.link = async (...args: Parameters<typeof filesystem.link>) => {
      if (args[1] === path.join(prepared.directory, 'computation.json'))
        throw Object.assign(new Error('synthetic publication failure'), { code: 'EIO' });
      return original(...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.executor.dispatch(prepared, signal()));
    } finally {
      filesystem.link = original;
      syncBuiltinESMExports();
    }
    await assert.rejects(fs.stat(path.join(prepared.directory, 'computation.json')), { code: 'ENOENT' });
    assert.equal(await f.executor.recoverKnown(prepared), null);
    assert.equal(
      await fs.readFile(path.join(prepared.directory, 'computation/files/result.txt'), 'utf8'),
      'synthetic 1\n'
    );
    const sandbox = JSON.parse(await fs.readFile(path.join(prepared.directory, 'sandbox.json'), 'utf8'));
    assert.equal(sandbox.scratch, f.scratch);
    await assert.rejects(f.executor.dispatch(prepared, signal()), { kind: 'unknown' });
  }
);

for (const provider of ['openai', 'anthropic'] as const)
  shard()(
    provider + ' computation capture failure persists the inventory gap in its bound record',
    solveHost,
    async () => {
      const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
      const prepared = await f.executor.prepare(f.request, signal());
      const original = filesystem.open;
      let failed = false;
      filesystem.open = async (...args: Parameters<typeof filesystem.open>) => {
        const handle = await original(...args);
        if (
          String(args[0]).startsWith(path.join(prepared.directory, 'computation/files') + path.sep) &&
          args[1] === 'wx'
        )
          handle.sync = async () => {
            failed = true;
            throw new Error('synthetic capture flush failure');
          };
        return handle;
      };
      syncBuiltinESMExports();
      let outcome;
      try {
        outcome = await f.executor.dispatch(prepared, signal());
      } finally {
        filesystem.open = original;
        syncBuiltinESMExports();
      }
      assert(failed);
      assert.equal(outcome.failure, 'storage');
      const text = await fs.readFile(path.join(prepared.directory, 'computation.json'), 'utf8');
      assert.equal(JSON.parse(text).captureIncomplete, true);
      assert.equal(outcome.computation!.recordSha256, digest(text));
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
    }
  );

shard()('Codex computation readiness helper bytes never become pre-submission workload', solveHost, async () => {
  const f = await computationFixture();
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.mode = 'signed_out';
  f.scenario.accountDelayMs = 1600;
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.state, 'rejected_before_execution');
  assert.equal(outcome.failure, 'authentication');
  assert.equal(outcome.profile!.providerSubmission, 'not_submitted');
  assert.equal(outcome.profile!.computation!.scratchBytes, null);
  assert.equal(outcome.profile!.computation!.commands, 0);
  assert(outcome.profile!.elapsedMs! >= 1600);
  assert.equal(await fs.readFile(path.join(f.scratch, 'tmp/readiness-helper'), 'utf8'), 'local probe bytes');
  assert(!(await f.audit()).some((row) => row.method === 'turn/start'));
});

for (const limit of ['files', 'scratch_bytes'])
  shard(burstApart)(
    'Codex computation preserves a proven ' + limit + ' overrun in an incomplete inventory',
    solveHost,
    async () => {
      const f = await computationFixture();
      if (limit === 'scratch_bytes') (f.request.task.profile as any).computation.limits.scratchBytes = 1;
      // Make the whole over-bound inventory visible in one rename after submission.
      // Creating files one by one races the live monitor, which may correctly stop
      // the process above 128 files before the inventory exceeds its 4096-entry bound.
      const burst = path.join(f.root, 'computation-burst');
      await fs.mkdir(burst);
      for (let entry = 0; entry < 4100; entry++) await fs.writeFile(path.join(burst, `generated-${entry}`), 'x');
      f.scenario.computationBurst = burst;
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, 'computation_budget');
      assert.equal(outcome.profile!.termination, 'computation_budget');
      assert.equal(outcome.profile!.computation!.budget, limit);
      assert.equal(
        JSON.parse(await fs.readFile(path.join(prepared.directory, 'computation.json'), 'utf8')).captureIncomplete,
        true
      );
      assert(
        limit === 'files'
          ? outcome.profile!.computation!.producedFiles! > 128
          : outcome.profile!.computation!.scratchBytes! > 1
      );
    }
  );

shard()(
  'c#153: solve preparation probes tools on the harness search path, never a package bin',
  solveHost,
  async () => {
    const f = await computationFixture();
    // A profile whose solve is told the tools it can run (the runtime capability probe).
    f.request.task.profile = (await researchReliabilityFixtures()).solving.tasks.find(
      (task) => task.model.provider === 'openai'
    )!.profile;
    const decoy = path.join(f.root, 'project', 'node_modules', '.bin');
    const ran = path.join(f.root, 'decoy-ran');
    await fs.mkdir(decoy, { recursive: true });
    for (const name of ['python3', 'python']) {
      await fs.writeFile(path.join(decoy, name), `#!/bin/sh\necho "$0" >> '${ran}'\necho "Python 3.99.0"\n`);
      await fs.chmod(path.join(decoy, name), 0o700);
    }
    const executor = new SubscriptionExecutor({
      ...f.options,
      env: { ...f.options.env, PATH: [decoy, process.env.PATH].join(path.delimiter) },
    });
    const prepared = await executor.prepare(f.request, signal());
    assert.ok(prepared.runtimeCapabilities);
    await assert.rejects(fs.stat(ran), { code: 'ENOENT' });
  }
);

for (const provider of ['openai', 'anthropic'] as const)
  for (const count of [256, 257])
    shard()(
      `reliability ${provider}: ${count} files bind the updated profile, capture and observation`,
      solveHost,
      async () => {
        const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
        const modern = await researchReliabilityFixtures();
        f.request.task.profile = modern.solving.tasks.find((task) => task.model.provider === provider)!.profile;
        const fill = provider === 'anthropic' ? { files: count - 75, runtimeFiles: 75 } : { files: count };
        if (provider === 'openai')
          f.scenario.execCommands = [{ fill, arguments: { cmd: 'synthetic file inventory' }, output: 'synthetic' }];
        else f.scenario.bashCommands = [{ fill, output: 'synthetic' }];
        await f.setScenario();
        const prepared = await f.executor.prepare(f.request, signal());
        assert.equal(
          prepared.request.user,
          f.request.user + '\n\n' + runtimeCapabilityInput(prepared.runtimeCapabilities!)
        );
        f.scenario.user = prepared.request.user;
        await f.setScenario();

        const outcome = await f.executor.dispatch(prepared, signal());
        assert.equal(outcome.failure, count === 257 ? 'computation_budget' : null);
        const p = profileObservationSchema.parse(outcome.profile);
        assert.equal(p.computation!.producedFiles, count);
        assert.equal(p.computation!.fileAccounting!.capture.enumeratedFiles, count);
        assert.equal(p.computation!.fileAccounting!.capture.complete, true);
        const evidence = (await readComputationEvidence(prepared.directory, outcome.computation))!;
        assert.equal(evidence.missing, false);
        assert.equal(evidence.record.format, 'coldharvest-computation-record-v2');
        assert.equal(evidence.record.files.length, 256);
        assert.equal(evidence.record.omittedFiles.fileLimit, count - 256);
        assert.deepEqual(evidence.record.fileAccounting, p.computation!.fileAccounting);
        if (provider === 'anthropic')
          assert.equal(evidence.record.files.filter((file) => file.root === 'runtime').length, count === 257 ? 74 : 75);
        assert.deepEqual(
          await f.executor.recoverKnown(prepared),
          outcome,
          'recovering retained evidence never redispatches'
        );
      }
    );

for (const provider of ['openai', 'anthropic'] as const) {
  shard()(
    `${provider} v3 novelty: acknowledged grammar elicits leads and retained output recovers without inference`,
    async () => {
      const f = await profiledFixture(provider);
      const profile = {
        ...f.profiles.workflow.plan.roleProfiles!.find((value) => value.role === 'novelty')!,
        format: 'execution-profile-v3' as const,
        computation: null,
      };
      const output = f.shared.outputs.find((value) => value.kind === 'novelty')!;
      Object.assign(f.request.task, {
        kind: 'novelty',
        profile,
        model: profile.model,
        problemVersionId: output.problemVersionId,
      });
      f.research.result = { ...output, retrieval: { ...output.retrieval, materialLeads: [] } };
      Object.assign(f.scenario, {
        model: profile.model.modelId,
        effort: profile.model.effort,
        maxToolCalls: profile.limits.maxToolCalls,
      });
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      // Issue 46 B03: novelty is per-verdict anyOf branches; every branch elicits material leads.
      for (const branch of JSON.parse(prepared.input).outputSchema.properties.result.anyOf)
        assert(branch.properties.retrieval.required.includes('materialLeads'));
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, null);
      assert.deepEqual(outcome.research, f.research);
      const before = await f.audit();
      assert.deepEqual(await new SubscriptionExecutor(f.options).dispatch(prepared, signal()), outcome);
      assert.deepEqual(await f.audit(), before);
    }
  );

  // Issue 46 B03: an input prepared and acknowledged by the earlier client keeps its exact grammar after upgrade.
  shard()(
    `${provider} novelty: an input acknowledged with the pre-46 grammar dispatches with exactly that grammar`,
    async () => {
      const f = await profiledFixture(provider);
      const prepared = await f.executor.prepare(f.request, signal());
      const legacy = outputSchema(f.request.task.kind, f.request.task.profile, false);
      const current = JSON.parse(prepared.input).outputSchema;
      assert.deepEqual(current, outputSchema(f.request.task.kind, f.request.task.profile));
      assert.notDeepEqual(current, legacy);
      const input = canonicalTransportJson({ ...JSON.parse(prepared.input), outputSchema: legacy });
      const old = { ...prepared, input, inputSha256: digest(input) };
      await fs.writeFile(path.join(old.directory, 'prepared.json'), canonicalTransportJson(old));
      f.scenario.user = old.request.user;
      f.scenario.expectOutputSchema = legacy;
      await f.setScenario();
      const outcome = await new SubscriptionExecutor(f.options).dispatch(old, signal());
      assert.equal(outcome.failure, null);
      assert.equal(outcome.state, 'returned');
      assert.equal((await f.audit()).filter((row) => row.kind === 'dispatch').length, 1);
      // A new preparation sends the per-verdict branches.
      const g = await profiledFixture(provider);
      g.scenario.expectOutputSchema = current;
      await g.setScenario();
      const fresh = await g.executor.prepare(g.request, signal());
      g.scenario.user = fresh.request.user;
      await g.setScenario();
      assert.equal((await g.executor.dispatch(fresh, signal())).failure, null);
    }
  );

  shard()(
    `${provider} v3 novelty: older acknowledged grammar is preserved and refused before new inference`,
    async () => {
      const f = await profiledFixture(provider);
      const profile = {
        ...f.profiles.workflow.plan.roleProfiles!.find((value) => value.role === 'novelty')!,
        format: 'execution-profile-v3' as const,
        computation: null,
      };
      const output = f.shared.outputs.find((value) => value.kind === 'novelty')!;
      Object.assign(f.request.task, {
        kind: 'novelty',
        profile,
        model: profile.model,
        problemVersionId: output.problemVersionId,
      });
      Object.assign(f.scenario, {
        model: profile.model.modelId,
        effort: profile.model.effort,
        maxToolCalls: profile.limits.maxToolCalls,
      });
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const input = canonicalTransportJson({ ...JSON.parse(prepared.input), outputSchema: outputSchema('novelty') });
      const old = { ...prepared, input, inputSha256: digest(input) };
      await fs.writeFile(path.join(old.directory, 'prepared.json'), canonicalTransportJson(old));
      const bytes = await fs.readFile(path.join(old.directory, 'prepared.json'));
      const before = await f.audit();
      const outcome = await f.executor.dispatch(old, signal());
      assert.equal(outcome.state, 'rejected_before_execution');
      assert.equal(outcome.failure, 'unsupported_capability');
      assert.deepEqual(await f.audit(), before);
      assert.deepEqual(await fs.readFile(path.join(old.directory, 'prepared.json')), bytes);
    }
  );
}

for (const provider of ['openai', 'anthropic'] as const)
  for (const mode of ['selected', 'missing', 'truncated'] as const)
    shard()(
      `compact native ${provider}: ${mode} handoff retains exact files and replay never calls again`,
      solveHost,
      async () => {
        const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
        const compact = await researchCompactFixtures();
        const profile = compact.profiles.find((p) => p.role === 'solve' && p.model.provider === provider)!;
        f.request.task.profile = profile;
        f.request.task.model = profile.model;
        const manifest = {
          ...compact.manifest,
          result: { ...compact.manifest.result, problemVersionId: f.request.task.problemVersionId! },
          files: [{ path: mode === 'missing' ? 'unwritten.md' : 'report.md' }, { path: 'data.bin' }],
        };
        const report = 'SYNTHETIC complete report\r\n'.repeat(40_000);
        const binary = Buffer.from([0, 255, 13, 10, 128]);
        const commands = [
          { write: 'report.md', writeText: report },
          { write: 'data.bin', writeBase64: binary.toString('base64') },
          { write: 'not-selected.txt', writeText: 'unselected retained evidence' },
        ];
        Object.assign(f.scenario, {
          research: manifest,
          model: profile.model.modelId,
          effort: profile.model.effort,
          execCommands: provider === 'openai' ? commands : undefined,
          bashCommands: provider === 'anthropic' ? commands : undefined,
          ...(mode === 'truncated' ? { finalText: JSON.stringify(manifest).slice(0, -12) } : {}),
        });
        await f.setScenario();
        const prepared = await f.executor.prepare(f.request, signal());
        f.scenario.user = prepared.request.user;
        await f.setScenario();
        const input = JSON.parse(prepared.input);
        assert.deepEqual(Object.keys(input.outputSchema.properties.files.items.properties), ['path']);
        const outcome = await f.executor.dispatch(prepared, signal());
        assert.equal(outcome.failure, mode === 'selected' ? null : 'invalid_output');
        if (mode === 'selected') {
          assert.equal(outcome.state, 'returned');
          assert.deepEqual(outcome.research, manifest);
        }
        const evidence = (await readComputationEvidence(prepared.directory, outcome.computation))!;
        assert.equal(evidence.missing, false);
        const prefix = provider === 'anthropic' ? 'scratch/' : '';
        assert.deepEqual(evidence.files.find((file) => file.path === prefix + 'report.md')!.bytes, Buffer.from(report));
        assert.deepEqual(evidence.files.find((file) => file.path === prefix + 'data.bin')!.bytes, binary);
        assert(evidence.files.some((file) => file.path === prefix + 'not-selected.txt'));
        // A later live-scratch edit cannot replace the already captured bytes.
        await fs.writeFile(path.join(f.scratch, 'report.md'), 'changed after capture');
        const before = await f.audit();
        assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
        assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
        assert.deepEqual(await f.audit(), before);
        const restored = (await readComputationEvidence(prepared.directory, outcome.computation))!;
        assert.deepEqual(restored.files.find((file) => file.path === prefix + 'report.md')!.bytes, Buffer.from(report));
      }
    );

for (const provider of ['openai', 'anthropic'] as const)
  shard()(
    `compact native ${provider}: default supervisor honors the 400-minute profile and still stops at its timer`,
    solveHost,
    async (t) => {
      const f =
        provider === 'openai' ? await computationFixture('openai', 'hang') : await claudeComputationFixture('hang');
      const compact = await researchCompactFixtures();
      const profile = compact.profiles.find((p) => p.role === 'solve' && p.model.provider === provider)!;
      Object.assign(f.request.task, { profile, model: profile.model });
      Object.assign(f.scenario, { model: profile.model.modelId, effort: profile.model.effort });
      const { timeoutMs: _fixtureTimeout, ...options } = f.options;
      const executor = new SubscriptionExecutor(options);
      assert.doesNotThrow(() => new SubscriptionExecutor({ ...options, timeoutMs: profile.limits.deadlineMs }));
      assert.throws(
        () => new SubscriptionExecutor({ ...options, timeoutMs: profile.limits.deadlineMs + 1 }),
        ProviderError
      );
      const prepared = await executor.prepare(f.request, signal());
      f.scenario.user = prepared.request.user;
      await f.setScenario();
      const timers: number[] = [];
      const schedule = globalThis.setTimeout;
      // Readiness and the research process both receive the remaining allowance.
      // Once the fixture has the prompt, only the research timer is still armed.
      const armed = new Map<ReturnType<typeof setTimeout>, () => void>();
      const cancelTimer = globalThis.clearTimeout;
      t.mock.method(globalThis, 'clearTimeout', (timer: ReturnType<typeof setTimeout>) => {
        armed.delete(timer);
        cancelTimer(timer);
      });
      t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
        timers.push(ms);
        const timer = schedule(callback, ms, ...args);
        if (ms > 23_000_000 && ms <= 24_000_000) armed.set(timer, () => callback(...args));
        return timer;
      });
      const caller = new AbortController();
      const run = executor.dispatch(prepared, AbortSignal.any([caller.signal, AbortSignal.timeout(25000)]));
      try {
        await eventually(async () => (await f.audit()).some((row) => row.kind === 'dispatch'), 20000);
        assert.equal(armed.size, 1, 'the submitted research timer is still armed');
        const [timer, expire] = [...armed.entries()][0]!;
        clearTimeout(timer);
        expire();
        await run;
      } finally {
        caller.abort();
        await run;
      }
      const outcome = await run;
      assert(timers.some((ms) => ms > 23_000_000 && ms <= 24_000_000));
      assert(!timers.includes(5_400_000));
      assert(timers.includes(15000));
      assert.equal(outcome.failure, 'timeout');
      assert.equal(outcome.state, 'unknown');
      assert.equal(outcome.profile!.termination, 'task_timeout');
      const before = await f.audit();
      assert.deepEqual(await executor.dispatch(prepared, signal()), outcome);
      assert.deepEqual(await f.audit(), before);
    }
  );

for (const provider of ['openai', 'anthropic'] as const)
  for (const mode of [
    'failed',
    'missing',
    'wrong_session',
    'missing_session',
    'invalid_status',
    'generic_error',
    'error_then_failed',
    // #179 W8j: the terminal frame arrives a moment after the stated error, and is still the run's end.
    'error_then_failed_late',
    'error_then_wrong_session',
    'malformed_then_terminal',
    'truncated',
  ] as const)
    shard()(`compact terminal ${provider}: ${mode} preserves evidence and never redispatches`, solveHost, async () => {
      const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
      const compact = await researchCompactFixtures();
      const profile = compact.profiles.find((p) => p.role === 'solve' && p.model.provider === provider)!;
      Object.assign(f.request.task, { profile, model: profile.model });
      const report = 'SYNTHETIC retained report\r\n';
      const manifest = {
        ...compact.manifest,
        result: { ...compact.manifest.result, problemVersionId: f.request.task.problemVersionId! },
        files: [{ path: 'report.md' }],
      };
      const error = { message: 'Incomplete response returned, reason: max_output_tokens' };
      Object.assign(f.scenario, {
        model: profile.model.modelId,
        effort: profile.model.effort,
        research: manifest,
        ...(provider === 'openai'
          ? { execCommands: [{ write: 'report.md', writeText: report }] }
          : { bashCommands: [{ write: 'report.md', writeText: report }] }),
        ...(['failed', 'error_then_failed', 'error_then_failed_late', 'error_then_wrong_session'].includes(mode)
          ? { terminalStatus: provider === 'openai' ? 'failed' : 'error_during_execution', terminalError: error }
          : {}),
        ...(mode === 'error_then_failed_late' ? { terminalDelayMs: 400 } : {}),
        ...(mode === 'missing' ? { omitTerminal: true } : {}),
        ...(['wrong_session', 'error_then_wrong_session'].includes(mode) ? { terminalSession: randomUUID() } : {}),
        ...(mode.startsWith('error_then_') ? { errorBeforeTerminal: error } : {}),
        ...(mode === 'missing_session' ? { terminalSession: null } : {}),
        ...(mode === 'invalid_status' ? { terminalStatus: 'unrecognized_status' } : {}),
        ...(mode === 'generic_error' ? { genericError: error } : {}),
        ...(mode === 'malformed_then_terminal' ? { malformedBeforeTerminal: true } : {}),
        ...(mode === 'truncated' ? { finalText: JSON.stringify(manifest).slice(0, -12) } : {}),
      });
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      f.scenario.user = prepared.request.user;
      await f.setScenario();
      const outcome = await f.executor.dispatch(prepared, signal());
      const settled = [
        'failed',
        'error_then_failed',
        'error_then_failed_late',
        'malformed_then_terminal',
        'truncated',
      ].includes(mode);
      if (mode === 'malformed_then_terminal') assert.equal(outcome.failure, 'invalid_output');
      assert.equal(outcome.state, settled ? 'interrupted' : 'unknown');
      assert.equal(outcome.profile!.control!.localProcess, 'stopped');
      assert.equal(outcome.profile!.control!.clientExecutionId, f.request.executionId);
      assert.equal(!!outcome.profile!.control!.terminal, settled);
      if (mode === 'failed' || mode === 'generic_error' || mode.startsWith('error_then_')) {
        assert.equal(outcome.failure, 'output_limit');
        assert.equal(outcome.profile!.control!.localStop, 'none');
      }
      const evidence = (await readComputationEvidence(prepared.directory, outcome.computation))!;
      assert(evidence.files.some((file) => file.bytes.equals(Buffer.from(report))));
      const saved = await fs.readFile(path.join(prepared.directory, 'outcome.json'));
      const before = await f.audit();
      assert.deepEqual(await new SubscriptionExecutor(f.options).recoverKnown(prepared), outcome);
      assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
      assert.deepEqual(await f.audit(), before);
      assert.deepEqual(await fs.readFile(path.join(prepared.directory, 'outcome.json')), saved);
      if (mode === 'failed') {
        for (const change of ['execution', 'session', 'request', 'process', 'missing_control', 'missing_failure']) {
          const altered = JSON.parse(saved.toString());
          const control = altered.outcome.profile.control;
          if (change === 'execution') control.clientExecutionId = randomUUID();
          if (change === 'session') control.terminal.providerSessionId = randomUUID();
          if (change === 'request') control.terminal.providerRequestId = randomUUID();
          if (change === 'process') control.localProcess = 'unknown';
          if (change === 'missing_control') delete altered.outcome.profile.control;
          if (change === 'missing_failure') altered.outcome.failure = null;
          altered.outcomeSha256 = digest(canonicalTransportJson(altered.outcome));
          await fs.writeFile(path.join(prepared.directory, 'outcome.json'), canonicalTransportJson(altered));
          await assert.rejects(
            f.executor.recoverKnown(prepared),
            (error: unknown) => error instanceof ProviderError && error.kind === 'storage'
          );
        }
        await fs.writeFile(path.join(prepared.directory, 'outcome.json'), saved);
        assert.deepEqual(await f.audit(), before);
      }
    });

for (const provider of ['openai', 'anthropic'] as const)
  shard()(`compact terminal ${provider}: uncomputed roles retain inline grammar and bound terminal proof`, async () => {
    const f = await profiledFixture(provider);
    const profile = { ...f.request.task.profile!, format: 'execution-profile-v4' as const, computation: null };
    assert(profile.role !== 'solve');
    Object.assign(f.request.task, { profile, model: profile.model });
    Object.assign(f.scenario, { model: profile.model.modelId, effort: profile.model.effort });
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'returned');
    assert.equal(outcome.failure, null);
    assert.deepEqual(outcome.research, f.research);
    assert.equal(outcome.profile!.control!.localProcess, 'stopped');
    assert(outcome.profile!.control!.terminal);
    assert.equal(outcome.computation, undefined);
    assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
  });

for (const provider of ['openai', 'anthropic'] as const)
  shard()(
    `compact terminal ${provider}: local return-byte limit preserves successful terminal without provider-limit claim`,
    async () => {
      const f = await profiledFixture(provider);
      const profile = { ...f.request.task.profile!, format: 'execution-profile-v4' as const, computation: null };
      Object.assign(f.request.task, { profile, model: profile.model });
      Object.assign(f.scenario, {
        model: profile.model.modelId,
        effort: profile.model.effort,
        research: { ...f.research, oversized: 'a'.repeat(16 * 1024 * 1024) },
      });
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.state, 'interrupted');
      assert.equal(outcome.failure, 'output_limit');
      assert.equal(outcome.profile!.control!.localStop, 'other_limit');
      assert.equal(outcome.profile!.control!.terminal!.status, provider === 'openai' ? 'completed' : 'success');
      assert.equal(outcome.profile!.control!.localProcess, 'stopped');
      assert.equal(outcome.research, null);
      const before = await f.audit();
      assert.deepEqual(await f.executor.recoverKnown(prepared), outcome);
      assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
      assert.deepEqual(await f.audit(), before);
    }
  );

for (const shape of ['assistant', 'error'] as const)
  shard()(
    `#179 W8j: a result frame the harness writes a moment after its stated error (${shape} frame) is kept in raw evidence`,
    async () => {
      const f = await profiledFixture('anthropic');
      const profile = { ...f.request.task.profile!, format: 'execution-profile-v4' as const, computation: null };
      Object.assign(f.request.task, { profile, model: profile.model });
      const error = { message: 'Incomplete response returned, reason: max_output_tokens' };
      Object.assign(f.scenario, {
        model: profile.model.modelId,
        effort: profile.model.effort,
        terminalIsError: true,
        ...(shape === 'assistant' ? { errorBeforeTerminal: error } : { standaloneErrorBeforeTerminal: error }),
        terminalDelayMs: 400,
      });
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.state, 'unknown');
      assert.equal(outcome.failure, 'output_limit');
      const raw = await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8');
      const frames = raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert(frames.some((value) => value.type === shape && value.error));
      assert(frames.some((value) => value.type === 'result' && value.subtype === 'success' && value.is_error === true));
    }
  );

shard()(
  'compact terminal anthropic: contradictory success/error stays unknown with raw evidence retained',
  async () => {
    const f = await profiledFixture('anthropic');
    const profile = { ...f.request.task.profile!, format: 'execution-profile-v4' as const, computation: null };
    Object.assign(f.request.task, { profile, model: profile.model });
    Object.assign(f.scenario, {
      model: profile.model.modelId,
      effort: profile.model.effort,
      terminalIsError: true,
      errorBeforeTerminal: { message: 'Incomplete response returned, reason: max_output_tokens' },
    });
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.failure, 'output_limit');
    assert.equal(outcome.profile!.control!.terminal, null);
    const raw = await fs.readFile(path.join(prepared.directory, 'stdout.ndjson'), 'utf8');
    assert(
      raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .some((value) => value.type === 'result' && value.subtype === 'success' && value.is_error === true)
    );
    const before = await f.audit();
    assert.deepEqual(await f.executor.dispatch(prepared, signal()), outcome);
    assert.deepEqual(await f.audit(), before);
  }
);

for (const split of [false, true])
  for (const malformed of [false, true])
    shard()(`compact terminal drain preserves later frames: split=${split}, malformedJson=${malformed}`, async () => {
      const f = await fixture();
      const first = malformed ? '{invalid JSON\n' : JSON.stringify({ kind: 'invalid' }) + '\n';
      const rest = JSON.stringify({ kind: 'tool' }) + '\n' + JSON.stringify({ kind: 'terminal' }) + '\n';
      const script = `process.on('SIGTERM', () => {});
        ${
          split
            ? `process.stdout.write(${JSON.stringify(first)}); setTimeout(() => process.stdout.write(${JSON.stringify(rest)}, () => process.exit(0)), 150);`
            : `process.stdout.write(${JSON.stringify(first + rest)}, () => process.exit(0));`
        }`;
      const normal: string[] = [],
        terminals: string[] = [];
      const native = new NativeProcess({
        binary: process.execPath,
        args: ['-e', script],
        cwd: f.root,
        env: { PATH: process.env.PATH },
        signal: signal(),
        timeoutMs: 2000,
        json: true,
        onMessage: (value) => {
          normal.push((value as { kind: string }).kind);
          throw new ProviderError('invalid_output');
        },
        onDrainMessage: (value) => {
          if ((value as { kind: string }).kind === 'terminal') terminals.push('terminal');
        },
      });
      native.end();
      await native.done;
      assert.equal(native.failure, 'invalid_output');
      assert.equal(native.localProcessStopped, true);
      assert.deepEqual(normal, malformed ? [] : ['invalid']);
      assert.deepEqual(terminals, ['terminal']);
    });

// Issue 28 B05: go-v1.6 computed native solves expose a read-only, advisory budget status during commands.
for (const provider of ['openai', 'anthropic'] as const)
  shard()(
    `compact native ${provider}: commands see the budget status and delivered observations enter the control`,
    solveHost,
    async () => {
      const { budgetStatusRoot } = await import('../src/providers/budget-status.ts');
      const { budgetObservationSchema } = await import('@coldharvest/contracts/go-v1');
      const f = provider === 'openai' ? await computationFixture() : await claudeComputationFixture();
      const compact = await researchCompactFixtures();
      const profile = compact.profiles.find((p) => p.role === 'solve' && p.model.provider === provider)!;
      f.request.task.profile = profile;
      f.request.task.model = profile.model;
      const manifest = {
        ...compact.manifest,
        result: { ...compact.manifest.result, problemVersionId: f.request.task.problemVersionId! },
        files: [{ path: 'report.md' }],
      };
      // The monitor inventories about once a second after submission, then every five seconds.
      const commands = [{ write: 'report.md', writeText: 'SYNTHETIC report\n', delay: 2500, readStatus: true }];
      Object.assign(f.scenario, {
        research: manifest,
        model: profile.model.modelId,
        effort: profile.model.effort,
        execCommands: provider === 'openai' ? commands : undefined,
        bashCommands: provider === 'anthropic' ? commands : undefined,
      });
      await f.setScenario();
      const prepared = await f.executor.prepare(f.request, signal());
      f.scenario.user = prepared.request.user;
      await f.setScenario();
      const outcome = await f.executor.dispatch(prepared, signal());
      assert.equal(outcome.failure, null);
      const seen = (await f.audit()).filter((row: any) => row.kind === 'status');
      assert.equal(seen.length, 1);
      const file: string = seen[0].path;
      assert(file.startsWith(budgetStatusRoot() + path.sep), file);
      const shown = JSON.parse(seen[0].text);
      assert.equal(shown.format, 'coldharvest-budget-status-v1');
      // The fixture executor's short operator cap is the hard stop actually scheduled, so the visible
      // deadline and advice follow it; recorded observations keep the pinned 400-minute deadline.
      const cap = Math.min(f.options.timeoutMs ?? 24_000_000, 24_000_000);
      assert.deepEqual([shown.deadlineMs, shown.fileLimit], [cap, 256]);
      assert.equal(shown.advice, cap <= 600_000 ? 'stop' : 'continue');
      // The lane's status directory is removed after the run; the evidence directory never held it.
      await assert.rejects(fs.access(path.dirname(file)));
      assert(!file.startsWith(prepared.directory) && !file.startsWith(f.scratch));
      const budget = outcome.profile!.control!.budget;
      assert(budget.length >= 1, 'a delivered observation is recorded');
      for (const sample of budget) {
        budgetObservationSchema.parse(sample);
        assert.equal(sample.delivery, 'status_file');
        assert.deepEqual([sample.deadlineMs, sample.fileLimit, sample.diagnostics], [24_000_000, 256, null]);
      }
      assert(budget.at(-1)!.elapsedMs <= outcome.profile!.elapsedMs!);
    }
  );

shard()('older computed native plans get no budget status variable', solveHost, async () => {
  const f = await claudeComputationFixture();
  f.scenario.bashCommands = [{ write: 'out.txt', readStatus: true }];
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.user = prepared.request.user;
  await f.setScenario();
  await f.executor.dispatch(prepared, signal());
  const seen = (await f.audit()).filter((row: any) => row.kind === 'status');
  assert.deepEqual(
    seen.map((row: any) => row.path),
    [null]
  );
  assert.notEqual(f.request.task.profile?.format, 'execution-profile-v4');
});

shard()('an unavailable budget status surface never blocks a go-v1.6 computed solve', solveHost, async (t) => {
  const { BudgetStatus } = await import('../src/providers/budget-status.ts');
  t.mock.method(BudgetStatus, 'create', async () => {
    throw new ProviderError('storage');
  });
  const f = await claudeComputationFixture();
  const compact = await researchCompactFixtures();
  const profile = compact.profiles.find((p) => p.role === 'solve' && p.model.provider === 'anthropic')!;
  f.request.task.profile = profile;
  f.request.task.model = profile.model;
  const manifest = {
    ...compact.manifest,
    result: { ...compact.manifest.result, problemVersionId: f.request.task.problemVersionId! },
    files: [{ path: 'report.md' }],
  };
  Object.assign(f.scenario, {
    research: manifest,
    model: profile.model.modelId,
    effort: profile.model.effort,
    bashCommands: [{ write: 'report.md', writeText: 'SYNTHETIC report\n', readStatus: true }],
  });
  await f.setScenario();
  const prepared = await f.executor.prepare(f.request, signal());
  f.scenario.user = prepared.request.user;
  await f.setScenario();
  const outcome = await f.executor.dispatch(prepared, signal());
  assert.equal(outcome.failure, null);
  assert.equal(outcome.state, 'returned');
  assert.deepEqual(
    (await f.audit()).filter((row: any) => row.kind === 'status').map((row: any) => row.path),
    [null]
  );
  assert.deepEqual(outcome.profile!.control!.budget, []);
});

// Issue 28 B07: a go-v1.6 computed Codex solve exports the budget status variable, so preparation checks
// that a participant include_only allowlist keeps it; an older computed plan never needs it.
shard()(
  'Codex go-v1.6 readiness refuses an allowlist that would strip the budget status variable',
  solveHost,
  async () => {
    const merge = { shellEnvironmentMerge: { include_only: ['PATH', 'HOME', 'NODE_*'] } };
    const older = await computationFixture();
    Object.assign(older.scenario, merge);
    await older.setScenario();
    await older.executor.prepare(older.request, signal());
    const f = await computationFixture();
    const compact = await researchCompactFixtures();
    const profile = compact.profiles.find((p) => p.role === 'solve' && p.model.provider === 'openai')!;
    f.request.task.profile = profile;
    f.request.task.model = profile.model;
    Object.assign(f.scenario, merge, { model: profile.model.modelId, effort: profile.model.effort });
    await f.setScenario();
    await assert.rejects(
      f.executor.prepare(f.request, signal()),
      capabilityDetail('config control shell_environment_policy (inherited command variables)')
    );
    assert(!(await f.audit()).some((row) => row.method === 'thread/start'));
    // The same profile prepares when the allowlist keeps both client variables.
    f.scenario.shellEnvironmentMerge = { include_only: ['PATH', 'HOME', 'NODE_*', 'COLDHARVEST_*'] };
    await f.setScenario();
    await f.executor.prepare(f.request, signal());
  }
);

shard()(
  'Codex computation: an execution never submitted gets no usage ledger at dispatch or recovery',
  solveHost,
  async () => {
    const f = await computationFixture('openai', 'startup_rollback');
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.profile!.providerSubmission, 'not_submitted');
    // The native process started and its capture exists, but no provider turn was written.
    await fs.access(path.join(prepared.directory, 'stdout.ndjson'));
    await assert.rejects(fs.access(path.join(prepared.directory, 'usage-ledger.json')));
    assert((await f.executor.recoverKnown(prepared)) !== null);
    await assert.rejects(fs.access(path.join(prepared.directory, 'usage-ledger.json')));
    await assert.rejects(fs.access(path.join(prepared.directory, 'round-trips.json')));
  }
);

shard()(
  'Codex computation: the private round-trip record separates empty polls from stdin and splits time',
  solveHost,
  async () => {
    const f = await computationFixture();
    f.scenario.execCommands = [
      { arguments: { cmd: 'python3 batch.py', yield_time_ms: 10_000 }, running: true, output: 'case 1 done\n' },
      { name: 'write_stdin', arguments: { session_id: 7, chars: '', yield_time_ms: 1_000 }, running: true, output: '' },
      {
        name: 'write_stdin',
        arguments: { session_id: 7, chars: 'status\n', yield_time_ms: 500 },
        running: true,
        output: 'ok\n',
      },
      { name: 'write_stdin', arguments: { session_id: 7, chars: '', yield_time_ms: 1_000 }, output: 'case 2 done\n' },
    ];
    await f.setScenario();
    const prepared = await f.executor.prepare(f.request, signal());
    const outcome = await f.executor.dispatch(prepared, signal());
    assert.equal(outcome.failure, null);
    const { record, summary } = JSON.parse(
      await fs.readFile(path.join(prepared.directory, 'round-trips.json'), 'utf8')
    );
    assert.equal(record.format, 'coldharvest-round-trips-v1');
    assert.deepEqual(
      record.calls.map((call: { kind: string; requestedYieldMs: number | null; outputBytes: number | null }) => [
        call.kind,
        call.requestedYieldMs,
        call.outputBytes,
      ]),
      [
        // The scenario's native web search is timed as its own interval.
        ['web', null, null],
        ['command', 10_000, 12],
        ['empty_poll', 1_000, 0],
        ['stdin', 500, 3],
        ['empty_poll', 1_000, 12],
      ]
    );
    assert.equal(summary.commands, 1);
    assert.equal(summary.stdinWrites, 1);
    assert.equal(summary.emptyPolls.count, 2);
    assert.equal(summary.emptyPolls.withoutOutput, 1);
    // The command's exit was observed through the last poll; time is split by unions, never by adding intervals.
    assert(record.calls.find((call: { kind: string }) => call.kind === 'command').exitMs !== null);
    assert(summary.time.toolBusyMs + summary.time.modelOnlyMs === summary.elapsedMs);
    // Nonempty stdin keeps its contents in the private computation record.
    const computation = JSON.parse(await fs.readFile(path.join(prepared.directory, 'computation.json'), 'utf8'));
    assert(
      computation.commands.some((command: { command: string }) => command.command.includes('"chars":"status\\n"'))
    );
  }
);

// Client #41: live progress is display only.
for (const provider of ['anthropic', 'openai'] as const)
  shard()(`${provider}: a display that fails or hangs on live progress never stops or stalls the run`, async () => {
    for (const sink of ['throws', 'hangs'] as const) {
      const f = await fixture(provider);
      const prepared = await f.executor.prepare({ ...f.request, executionId: randomUUID() }, signal());
      const kinds: string[] = [];
      const outcome = await f.executor.dispatch(prepared, signal(), async (event) => {
        kinds.push(event.kind);
        if (event.kind !== 'progress') return;
        if (sink === 'throws') throw new Error('display failed');
        await new Promise<void>(() => {});
      });
      assert.equal(outcome.failure, null, `${provider} ${sink}`);
      assert.equal(outcome.state, 'returned', `${provider} ${sink}`);
      assert.ok(kinds.includes('progress'), `${provider} ${sink}: ${kinds.join(',')}`);
    }
  });

shard()(
  'the live progress queue shows the newest update after the current one, and drops a waiting one after it ends',
  async () => {
    const shown: number[] = [];
    let release = () => {};
    const queue = latestWins<number>(async (n) => {
      shown.push(n);
      if (n === 1) await new Promise<void>((resolve) => (release = resolve));
    });
    queue.show(1);
    queue.show(2);
    queue.show(3);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 2 was replaced by 3 while 1 was being shown.
    assert.deepEqual(shown, [1, 3]);
    shown.length = 0;
    const ending = latestWins<number>(async (n) => {
      shown.push(n);
      if (n === 1) await new Promise<void>((resolve) => (release = resolve));
    });
    ending.show(1);
    ending.show(2);
    ending.end();
    release();
    ending.show(4);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(shown, [1]);
    // A display that throws is swallowed and the next update is still shown.
    shown.length = 0;
    const failing = latestWins<number>(async (n) => {
      shown.push(n);
      throw new Error('display failed');
    });
    failing.show(1);
    failing.show(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(shown, [1, 2]);
  }
);
