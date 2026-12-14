// Offline, source-only preparation. References are actual staged policy receipt IDs/hashes.
// The task/context is deliberately standalone; it is never a server-issued workflow receipt.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { executionProfileSchema, policyRefSchema, screenExecutionLimits } from '@coldharvest/contracts/go-v1';
import { readPrivate, digest, validateRequest } from '../src/providers/storage.ts';
const inputSchema = z.strictObject({
  modelsFile: z.string().refine(path.isAbsolute),
  noveltyFile: z.string().refine(path.isAbsolute),
  modelPolicy: policyRefSchema,
  promptPolicy: policyRefSchema,
});
export async function prepareScreenSmoke(inputFile: string, outputFile: string) {
  if (!path.isAbsolute(inputFile) || !path.isAbsolute(outputFile)) throw new Error('Use absolute private files.');
  const read = (file: string) => readPrivate(path.dirname(file), path.basename(file));
  const input = inputSchema.parse(JSON.parse(await read(inputFile)));
  const modelsBytes = await read(input.modelsFile),
    promptBytes = await read(input.noveltyFile);
  if (
    digest(Buffer.from(modelsBytes)) !== input.modelPolicy.sha256 ||
    digest(Buffer.from(promptBytes)) !== input.promptPolicy.sha256
  )
    throw new Error('Private policy bytes do not match their staging receipts.');
  const models = JSON.parse(modelsBytes),
    prompt = JSON.parse(promptBytes);
  if (
    models.format !== 'coldharvest.local-models.v2' ||
    prompt.format !== 'coldharvest.prior-resolution.v1' ||
    typeof prompt.instructions !== 'string' ||
    !prompt.instructions.trim() ||
    models.noveltyPrompt?.id !== input.promptPolicy.id ||
    models.noveltyPrompt?.sha256 !== input.promptPolicy.sha256 ||
    models.providers?.openai?.api_key !== null ||
    models.providers?.anthropic?.subscription !== null ||
    models.providers?.anthropic?.api_key !== null
  )
    throw new Error('Expected the staged OpenAI-only subscription policy pair.');
  const route = models.providers.openai.subscription;
  const profile = executionProfileSchema.parse({
    format: 'execution-profile-v1',
    revision: `${models.revision}:novelty`,
    role: 'novelty',
    modelPolicy: input.modelPolicy,
    promptPolicy: input.promptPolicy,
    model: { ...route?.model, provider: 'openai', mode: 'subscription' },
    thinking: route?.thinking,
    limits: route?.limits,
  });
  if (
    profile.model.modelId !== 'gpt-6-luna' ||
    profile.model.effort !== 'low' ||
    profile.thinking !== 'provider_default' ||
    Object.entries(screenExecutionLimits).some(
      ([key, value]) => profile.limits[key as keyof typeof profile.limits] !== value
    )
  )
    throw new Error('The screen does not match the approved Luna/low controls.');
  const version = randomUUID();
  const system = `${prompt.instructions}\n\nStandalone operator smoke context (not a catalog task):\nTarget: There are infinitely many prime positive integers. Domain: positive integers; prime means exactly two positive divisors. Resolution criterion: a proof of this exact assertion. Check the primary statement/proof in Euclid, Elements, Book IX, Proposition 20. This bounded smoke must not explore an open problem or construct a new proof.\nProblem version for the structured result: ${version}\n`;
  const request = validateRequest({
    executionId: randomUUID(),
    system,
    user: 'Perform the bounded prior-resolution screen for the supplied standalone target, using actual retrieval. Return only the required structured result.',
    task: {
      id: randomUUID(),
      workflowId: randomUUID(),
      revision: 1,
      kind: 'novelty',
      state: 'awaiting_input',
      runId: null,
      problemVersionId: version,
      model: profile.model,
      profile,
      policy: input.promptPolicy,
      instructions: {
        id: randomUUID(),
        sha256: digest(Buffer.from(system)),
        byteLength: Buffer.byteLength(system),
      },
      acceptedInput: null,
      execution: null,
      critiqueTarget: null,
      solveSlotId: null,
      failure: null,
    },
  });
  // Output is new and private. The existing storage guard checks its parent directory.
  const directory = path.dirname(outputFile);
  const { privateDirectory } = await import('../src/providers/storage.ts');
  await privateDirectory(directory);
  await fs.writeFile(outputFile, JSON.stringify(request, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return {
    prepared: true,
    inferenceRequests: 0,
    standalone: true,
    modelPolicy: input.modelPolicy,
    promptPolicy: input.promptPolicy,
    requestSha256: digest(Buffer.from(await read(outputFile))),
  };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--policies' || args[2] !== '--out') {
    console.error(
      'Usage: node scripts/prepare-screen-smoke.mts --policies <absolute-private-receipt.json> --out <absolute-new-private-request.json>'
    );
    process.exitCode = 2;
  } else
    try {
      console.log(JSON.stringify(await prepareScreenSmoke(args[1]!, args[3]!)));
    } catch {
      console.error(
        'SMOKE_PREPARATION_STOP: verify the staged private files, receipt IDs/hashes and OpenAI-only profile. No provider was called.'
      );
      process.exitCode = 1;
    }
}
