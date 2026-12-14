// Source-only metadata checks from already checked/staged policy bytes. No workflow,
// task, thread, turn, quota request or provider API authentication call is created.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  canonicalTransportJson,
  compactSolveDeadlineMs,
  executionProfileSchema,
  frontierExecutionLimits,
  policyRefSchema,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import { prepareCodex } from '../src/providers/codex.ts';
import { prepareClaude } from '../src/providers/claude.ts';
import { profileComputation, requireNativeProfile } from '../src/providers/profile-budget.ts';
import { BudgetStatus } from '../src/providers/budget-status.ts';
import { digest, privateDirectory, readPrivate, writeExclusive } from '../src/providers/storage.ts';
import { ProviderError } from '../src/providers/types.ts';
import { withInterrupt } from '../src/interrupt.ts';

const inputs = z.strictObject({
  modelsFile: z.string().refine(path.isAbsolute),
  baseModelsFile: z.string().refine(path.isAbsolute),
  modelPolicy: policyRefSchema,
});
const roles = ['scout', 'novelty', 'solve_preparation', 'solve', 'critique'] as const;
const providers = ['openai', 'anthropic'] as const;
const modes = ['subscription', 'api_key'] as const;

export async function readinessProfiles(inputFile: string) {
  if (!path.isAbsolute(inputFile)) throw new Error('Use an absolute private policy receipt file.');
  const read = (file: string) => readPrivate(path.dirname(file), path.basename(file), 512 * 1024);
  const input = inputs.parse(JSON.parse(await read(inputFile)));
  const modelsBytes = await read(input.modelsFile),
    baseBytes = await read(input.baseModelsFile);
  const policy = JSON.parse(modelsBytes),
    base = JSON.parse(baseBytes);
  if (
    !['coldharvest.local-models.v3', 'coldharvest.local-models.v4', 'coldharvest.local-models.v5'].includes(
      policy.format
    ) ||
    base.format !== 'coldharvest.local-models.v1'
  )
    throw new Error('Use the checked v3/v4/v5 model policy and its exact v1 frontier base.');
  const baseRef = policyRefSchema.parse(policy.baseModelPolicy);
  if (digest(modelsBytes) !== input.modelPolicy.sha256 || digest(baseBytes) !== baseRef.sha256)
    throw new Error('Policy bytes do not match the supplied staging receipt and base reference.');
  const profiles: ExecutionProfile[] = [];
  const disabled: string[] = [];
  // These references are local markers solely for the shared profile validator.
  // Readiness never uses a prompt or sends these diagnostic profiles to a service.
  // Its receipt hashes controls only and never claims a server-issued profile.
  const noPrompt = { id: '00000000-0000-4000-8000-000000000000', sha256: digest('metadata-only; no prompt') };
  for (const provider of providers) {
    for (const mode of modes) {
      const screen = policy.providers?.[provider]?.[mode];
      if (screen === null || base.providers?.[provider] === null) {
        disabled.push(`${provider}/${mode}`);
        continue;
      }
      if (!screen || !base.providers?.[provider]) throw new Error('Missing explicit policy route.');
      for (const role of roles) {
        const selected = role === 'novelty' ? screen : null;
        profiles.push(
          executionProfileSchema.parse({
            // Issue 28 B05: the staged go-v1.6 policy (v5) issues execution-profile-v4.
            format:
              policy.format === 'coldharvest.local-models.v5'
                ? 'execution-profile-v4'
                : policy.format === 'coldharvest.local-models.v4'
                  ? 'execution-profile-v3'
                  : 'execution-profile-v2',
            revision: `metadata-readiness:${role}`,
            role,
            modelPolicy: input.modelPolicy,
            promptPolicy: noPrompt,
            model: { ...(selected?.model ?? base.providers[provider]), provider, mode },
            thinking: selected?.thinking ?? 'provider_default',
            limits:
              selected?.limits ??
              (policy.format === 'coldharvest.local-models.v5' && role === 'solve'
                ? { ...frontierExecutionLimits, deadlineMs: compactSolveDeadlineMs }
                : frontierExecutionLimits),
            computation:
              role === 'solve' && mode === 'subscription' ? policy.solve?.computation?.[provider]?.subscription : null,
          })
        );
      }
    }
  }
  if (!profiles.length) throw new Error('The policy enables no research routes.');
  // Validate every requested control before any native process, including API
  // configuration. API model availability, keys and funding remain unprobed.
  for (const profile of profiles) {
    if (profile.model.mode === 'subscription') requireNativeProfile(profile);
    else if (profile.role === 'novelty' && profile.limits.maxReasoningTokens === 0 && profile.thinking !== 'disabled')
      throw new ProviderError(
        'unsupported_capability',
        'the archived zero-reasoning screen requires disabled thinking'
      );
  }
  return { profiles, disabled, modelPolicy: input.modelPolicy, baseModelPolicy: baseRef };
}

export async function nextReadiness(
  inputFile: string,
  state: string,
  signal: AbortSignal,
  options: { env?: NodeJS.ProcessEnv; binaries?: { codex: string; claude: string } } = {}
) {
  if (!path.isAbsolute(state)) throw new Error('Use a new absolute private state directory.');
  const prepared = await readinessProfiles(inputFile);
  await privateDirectory(path.dirname(state));
  await fs.mkdir(state, { mode: 0o700 });
  const checked = [];
  const env = options.env ?? process.env;
  for (const profile of prepared.profiles) {
    signal.throwIfAborted();
    const { model, role, thinking, limits } = profile;
    const computation = profileComputation(profile);
    const directory = path.join(state, `${model.provider}-${model.mode}-${role}`);
    await fs.mkdir(directory, { mode: 0o700 });
    let version: string | null = null;
    try {
      if (model.mode === 'subscription')
        version =
          model.provider === 'openai'
            ? (
                await prepareCodex(
                  options.binaries?.codex ?? 'codex',
                  directory,
                  env,
                  signal,
                  model,
                  true,
                  !!computation,
                  BudgetStatus.applies(profile)
                )
              ).version
            : await prepareClaude(options.binaries?.claude ?? 'claude', directory, env, signal, model, profile);
    } catch (error) {
      await writeExclusive(
        state,
        'readiness-failed.json',
        JSON.stringify(
          {
            checked,
            failed: {
              provider: model.provider,
              mode: model.mode,
              role,
              reason: error instanceof ProviderError ? error.kind : 'local_input_or_storage',
              detail: error instanceof ProviderError ? (error.detail ?? null) : null,
            },
            metadataOnly: true,
            inferenceRequests: 0,
            liveQualified: false,
          },
          null,
          2
        ) + '\n'
      );
      throw error;
    }
    checked.push({
      provider: model.provider,
      mode: model.mode,
      role,
      modelId: model.modelId,
      effort: model.effort,
      computation: !!computation,
      version,
      controlsSha256: digest(canonicalTransportJson({ role, model, thinking, limits, computation })),
      scope: model.mode === 'api_key' ? 'configuration-only' : 'native-metadata',
      modelAvailability:
        model.mode === 'subscription' && model.provider === 'openai' ? 'catalog-confirmed' : 'unverified',
    });
  }
  const receipt = {
    observedAt: new Date().toISOString(),
    modelPolicy: prepared.modelPolicy,
    baseModelPolicy: prepared.baseModelPolicy,
    checked,
    disabled: prepared.disabled,
    metadataOnly: true,
    inferenceRequests: 0,
    liveQualified: false,
  };
  await writeExclusive(state, 'readiness.json', JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--policies' || args[2] !== '--state') {
    console.error(
      'Usage: node scripts/next-readiness.mts --policies <absolute-receipt.json> --state <absolute-new-directory>'
    );
    process.exitCode = 2;
  } else
    process.exitCode = await withInterrupt(async (signal) => {
      try {
        console.log(JSON.stringify(await nextReadiness(args[1]!, args[3]!, signal)));
        return 0;
      } catch (error) {
        console.error(
          `NEXT_READINESS_STOP reason=${error instanceof ProviderError ? error.kind : 'local_input_or_storage'}${
            error instanceof ProviderError && error.detail ? ` detail=${JSON.stringify(error.detail)}` : ''
          }`
        );
        return signal.aborted ? 130 : 1;
      }
    });
}
