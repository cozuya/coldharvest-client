// Source-only authenticated metadata check. No thread/start, turn/start, inference or usage probe.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCodex } from '../src/providers/codex.ts';
import { codexUsesBuiltInWeb } from '../src/providers/codex-runtime.ts';
import { ProviderError, type ModelPlan } from '../src/providers/types.ts';
import { withInterrupt } from '../src/interrupt.ts';
export async function openaiReadiness(
  state: string,
  signal: AbortSignal,
  options: { binary?: string; env?: NodeJS.ProcessEnv } = {}
) {
  if (!path.isAbsolute(state)) throw new Error('Use a new absolute private state directory.');
  await fs.mkdir(state, { mode: 0o700 });
  const checked = [];
  for (const [modelId, effort] of [
    ['gpt-6-luna', 'low'],
    ['gpt-6-astra', 'max'],
    ['gpt-6.3-astra', 'max'],
  ] as const) {
    const directory = path.join(state, modelId);
    await fs.mkdir(directory, { mode: 0o700 });
    const plan: ModelPlan = {
      provider: 'openai',
      mode: 'subscription',
      modelId,
      effort,
      capabilities: ['isolated_context', 'structured_output', 'retrieval'],
    };
    const result = await prepareCodex(
      options.binary ?? 'codex',
      directory,
      options.env ?? process.env,
      signal,
      plan,
      true
    );
    // A model with a reserved web.run (#42) is checked with the built-in web controls, the others with direct web.
    const retrievalRuntime = codexUsesBuiltInWeb(modelId)
      ? 'codex-builtin-web-item-v0.172.0'
      : 'codex-direct-web-v0.164.0';
    checked.push({ modelId, effort, version: result.version, retrievalRuntime });
  }
  const receipt = {
    observedAt: new Date().toISOString(),
    mode: 'subscription',
    provider: 'openai',
    checked,
    metadataOnly: true,
    inferenceRequests: 0,
    liveQualified: false,
  };
  await fs.writeFile(path.join(state, 'readiness.json'), JSON.stringify(receipt, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  return receipt;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--state') {
    console.error('Usage: node scripts/openai-readiness.mts --state <absolute-new-directory>');
    process.exitCode = 2;
  } else
    process.exitCode = await withInterrupt(async (signal) => {
      try {
        console.log(JSON.stringify(await openaiReadiness(args[1]!, signal)));
        return 0;
      } catch (error) {
        console.error(
          `OPENAI_READINESS_STOP reason=${error instanceof ProviderError ? error.kind : 'local_input_or_storage'}${
            error instanceof ProviderError && error.detail ? ` detail=${JSON.stringify(error.detail)}` : ''
          }`
        );
        return signal.aborted ? 130 : 1;
      }
    });
}
