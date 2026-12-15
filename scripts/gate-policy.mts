// Choices for isolated live-check databases only. Never read by the installed client.
import type { NoveltyCheck } from '@coldharvest/contracts/go-v2';
import { GateRefusal } from './live-gate-lib.mts';
export type GatePolicy = 'frontier' | 'cheap' | 'long-haul' | 'novelty' | 'verification' | 'publication';
/** No implicit fallback from an unknown option to a more expensive profile. */
export function gatePolicy(args: readonly string[]): GatePolicy {
  if (args.length === 0) return 'frontier';
  if (args.length === 1 && args[0] === '--cheap') return 'cheap';
  if (args.length === 1 && args[0] === '--long-haul') return 'long-haul';
  if (args.length === 1 && args[0] === '--novelty') return 'novelty';
  if (args.length === 1 && args[0] === '--verify') return 'verification';
  if (args.length === 1 && args[0] === '--publish') return 'publication';
  throw new GateRefusal(
    'Use serve [--cheap | --long-haul | --novelty | --verify | --publish], or serve --openai-model <frontier model>.'
  );
}
/** #42: OpenAI frontier models a frontier gate can stage, for a route check of each before the owner selects one. */
export const gateOpenAIFrontierModels = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'] as const;
export type GateOpenAIFrontierModel = (typeof gateOpenAIFrontierModels)[number];
/**
 * `serve --openai-model <id>`: the frontier OpenAI model to stage, one of `gateOpenAIFrontierModels`, only with the
 * frontier policy. Returns the remaining serve arguments and the model (the default when the option is absent).
 */
export function gateOpenAIModel(args: readonly string[]): { rest: string[]; model: GateOpenAIFrontierModel } {
  const at = args.indexOf('--openai-model');
  // The current frontier model (2026-12-11) by default; the earlier ones stay selectable for their route checks.
  if (at === -1) return { rest: [...args], model: 'gpt-6.3-astra' };
  const model = args[at + 1];
  if (
    args.filter((arg) => arg === '--openai-model').length !== 1 ||
    !gateOpenAIFrontierModels.some((known) => known === model)
  )
    throw new GateRefusal(`Give --openai-model once, as one of ${gateOpenAIFrontierModels.join(', ')}.`);
  const rest = args.filter((_, index) => index !== at && index !== at + 1);
  if (rest.length !== 0) throw new GateRefusal('--openai-model stages the frontier policy only.');
  return { rest, model: model as GateOpenAIFrontierModel };
}
export function gateRoutes(policy: GatePolicy, openaiModel: GateOpenAIFrontierModel = 'gpt-6.3-astra') {
  const frontier = policy === 'frontier' || policy === 'verification' || policy === 'publication';
  return [
    {
      provider: 'openai' as const,
      mode: 'subscription' as const,
      // Verification and publication keep gpt-6-astra: the gate's exact server pin (8d58862) chooses the OpenAI
      // formalizer itself, from gpt-6.2-astra and gpt-6-astra, so a 6.3 frontier there would not formalize on 6.3.
      // Move them with the coupled pin to a server at or after coldharvest 2a0591a. `--openai-model` chooses only
      // the frontier policy's model.
      modelId: policy === 'frontier' ? openaiModel : frontier ? 'gpt-6-astra' : 'gpt-6-luna',
      effort: frontier ? ('max' as const) : ('low' as const),
    },
    {
      provider: 'anthropic' as const,
      mode: 'subscription' as const,
      // #68 F1: exercise the approved Anthropic frontier model at its planned effort.
      modelId: frontier ? 'claude-mythos-5-2' : 'claude-haiku-5-5',
      effort: frontier ? ('max' as const) : ('low' as const),
    },
  ];
}

/** A scientifically inconclusive answer is usable. A failed or unmeasured lane is not a passing live check. */
export function requireNoveltyDeliveries(check: NoveltyCheck | undefined, target: 'CH-40' | 'CH-96' = 'CH-40') {
  const expected = new Map([
    ['anthropic', 'claude-sonnet-5-5'],
    // Server b1c9e3e (2026-12-15): the post-solve novelty check runs on GPT-6.1 Terra, the class of Sonnet 5.5.
    ['openai', 'gpt-6.1-terra'],
  ]);
  if (check?.input.problem.target !== target || check.providers.length !== expected.size)
    throw new GateRefusal(`The novelty spike must store a ${target} check on both subscription lanes.`);
  for (const {
    profile: { model },
    delivery,
  } of check.providers) {
    if (
      expected.get(model.provider) !== model.modelId ||
      model.effort !== 'high' ||
      model.mode !== 'subscription' ||
      delivery.provider !== model.provider ||
      delivery.output === null ||
      delivery.output.sources.some(({ access }) => access === 'full_text') ||
      delivery.failure !== null ||
      delivery.spendMicrousd === null
    )
      throw new GateRefusal(
        `A required ${target} lane did not deliver a valid assessment with supported source access and measured spend.`
      );
    expected.delete(model.provider);
  }
}
