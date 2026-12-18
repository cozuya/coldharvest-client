import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import { ProviderError } from './types.ts';

// Model metadata can select code-mode-only independently of feature flags. Keep web
// calls direct so their arguments and call IDs are observable; the nested surface
// excludes native utility/resource tools. No provider/model selection changes here.
export const codexRuntimeInstructions =
  'Use the direct web.run tool for retrieval: search_query for searches, and open/find/click/screenshot for page reading. Keep searches separate from page reading; do not combine them in one invocation. Other web actions are unavailable. Inside code mode, the only nested tools are this task’s ColdHarvest tools (submit, and status or check_statement where offered): call them from exec, and read a tool’s description in ALL_TOOLS for its full argument shape. Do not request MCP resources, agents, host execution or user input.';
/**
 * #179 W8n: the text before said the nested code-mode surface was empty, though the ColdHarvest tools are nested
 * there (live, Codex 0.177.4: a gpt-6 model's catalog entry is `code_mode_only` whatever the feature flags say). An
 * input prepared with it keeps it: it is launched, read back and recognized as it was prepared.
 */
export const codexRuntimeInstructionsBefore =
  'Use the direct web.run tool for retrieval: search_query for searches, and open/find/click/screenshot for page reading. Keep searches separate from page reading; do not combine them in one invocation. Other web actions are unavailable. The nested code-mode tool surface is empty. Do not request MCP resources, agents, host execution or user input.';
export const codexRuntimeControls: Readonly<Record<string, unknown>> = {
  'agents.enabled': false,
  'features.goals': false,
  'features.sleep_tool.enabled': false,
  'features.tool_suggest': false,
  'features.standalone_web_search': true,
  'features.code_mode.direct_only_tool_namespaces': ['web'],
  'features.code_mode.excluded_tool_namespaces': ['functions', 'clock', 'collaboration'],
  'tools.experimental_request_user_input.enabled': false,
  'tools.update_plan.enabled': false,
  developer_instructions: codexRuntimeInstructions,
};

/**
 * #42: models with their own reserved `web.run`. The API refuses a custom function of that name for them ("Function
 * 'web.run' is reserved for use by this model"), so they keep the harness's built-in web search. Live (Codex
 * 0.172.0) it runs inside code mode's `exec` and reports each search or page read as a `webSearch` item, with no raw
 * `web_search_call` (see the built-in branch in codex.ts). gpt-6.3-astra does the same (live, Codex 0.177.1,
 * 2026-12-11: the same 400 when offered the direct-only namespace; the built-in search counted). Codex's model catalog
 * has no flag for the reservation, so the list is explicit.
 */
export const codexReservedWebRunModels: ReadonlySet<string> = new Set(['gpt-6.2-astra', 'gpt-6.3-astra']);
export const codexUsesBuiltInWeb = (modelId: string): boolean => codexReservedWebRunModels.has(modelId);
export const codexBuiltInWebInstructions =
  'Use the built-in web search for retrieval: searches, and opening or finding text in pages. Keep searches separate from page reading. Other web actions are unavailable. Do not request MCP resources, agents, host execution or user input.';
// Both the standalone tool and a direct-only `web` code-mode namespace present web search as a custom `web.run`
// function (live: Codex 0.172.0, gpt-6.2-astra, both `tool_mode: code_mode_only`); the model then refuses the request.
// Without either, the harness offers its built-in web search tool.
export const codexBuiltInWebControls: Readonly<Record<string, unknown>> = Object.freeze({
  ...codexRuntimeControls,
  'features.standalone_web_search': false,
  'features.code_mode.direct_only_tool_namespaces': [],
  developer_instructions: codexBuiltInWebInstructions,
});
const codexRuntimeControlsBefore: Readonly<Record<string, unknown>> = Object.freeze({
  ...codexRuntimeControls,
  developer_instructions: codexRuntimeInstructionsBefore,
});
/**
 * The runtime controls a model is launched with. Given the controls an input was prepared with, an input prepared
 * before the instructions changed keeps its own (`codexRuntimeInstructionsBefore`).
 */
export const codexRuntimeControlsFor = (
  modelId: string,
  prepared?: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> =>
  codexUsesBuiltInWeb(modelId)
    ? codexBuiltInWebControls
    : prepared?.developer_instructions === codexRuntimeInstructionsBefore
      ? codexRuntimeControlsBefore
      : codexRuntimeControls;

/** Exactly the runtime controls of this model: a prepared input never carries another model's web surface. */
export function hasCodexRuntimeControls(controls: Readonly<Record<string, unknown>>, modelId: string): boolean {
  return Object.entries(codexRuntimeControlsFor(modelId, controls)).every(
    ([key, value]) => canonicalTransportJson(controls[key] ?? null) === canonicalTransportJson(value)
  );
}

export type CodexWebKind = 'search' | 'fetch';

// A web.run invocation is one call even when it batches queries/pages. The pinned
// server contract cannot represent one call in both categories. Reject mixed or
// unrecognized actions rather than silently dropping a fetch from a search batch.
/**
 * #156 (go-v2.25 3): how many retrievals a direct `web.run` asks for: each query and each page action. Unreadable
 * arguments count once; `codexWebKind` refuses them.
 */
export function codexWebCount(argumentsText: unknown): number {
  try {
    const args = JSON.parse(String(argumentsText)) as Record<string, unknown>;
    const count = ['search_query', 'open', 'find', 'click', 'screenshot']
      .map((key) => (Array.isArray(args?.[key]) ? (args[key] as unknown[]).length : 0))
      .reduce((sum, value) => sum + value, 0);
    return Math.max(1, count);
  } catch {
    return 1;
  }
}

export function codexWebKind(argumentsText: unknown): CodexWebKind {
  if (typeof argumentsText !== 'string') throw new ProviderError('invalid_output');
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(argumentsText);
  } catch {
    throw new ProviderError('invalid_output');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ProviderError('invalid_output');
  for (const [key, value] of Object.entries(args)) {
    if (value == null) continue;
    if (!['search_query', 'open', 'find', 'click', 'screenshot', 'response_length'].includes(key))
      throw new ProviderError('unsupported_capability');
    if (key === 'response_length') {
      if (typeof value !== 'string' || !['short', 'medium', 'long'].includes(value))
        throw new ProviderError('invalid_output');
    } else if (!Array.isArray(value) || value.some((item) => !item || typeof item !== 'object' || Array.isArray(item)))
      throw new ProviderError('invalid_output');
  }
  const search = Array.isArray(args.search_query) && args.search_query.length > 0;
  const fetch = ['open', 'find', 'click', 'screenshot'].some((key) => Array.isArray(args[key]) && args[key].length > 0);
  if (search === fetch) throw new ProviderError('unsupported_capability');
  return search ? 'search' : 'fetch';
}
