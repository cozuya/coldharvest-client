// Recorded-stream fixtures (#57 R7d). Turns the private capture of one native harness session (the
// `stdout.ndjson` of an execution directory) into a shape-only fixture: frame types, the harness's own field
// names, sizes and identifier-shaped codes, with every piece of content replaced by its length. The provider
// emulator replays such a fixture (`scenario.replayFile`), so a live failure can be kept as a test without
// keeping what was said.
//
//   node scripts/stream-fixture.mts <stdout.ndjson> | gzip -9n > test/fixtures/streams/<name>.json.gz
//
// Development tooling: never shipped, and it never writes anywhere but its standard output.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const streamFixtureFormat = 'ch-stream-fixture-v1';
/** A string replaced by its size: `{ "$text": <UTF-8 bytes> }`. Replay expands it to filler of that size. */
export type Shaped = null | boolean | number | string | { $text: number } | Shaped[] | { [key: string]: Shaped };
export interface StreamFixture {
  format: typeof streamFixtureFormat;
  /** What the capture named for the session, the model and its effort; replay binds them to its own. */
  bindings: { model: string | null; effort: string | null };
  /** Frames in order. A line that was not JSON is `{ "$unparsable": <bytes> }`. */
  frames: Shaped[];
}

/** The session id, wherever a frame carries it. Replay substitutes its own. */
export const sessionToken = '$session';
export const modelToken = '$model';
export const effortToken = '$effort';

/**
 * Field names whose values describe the shape of a frame, not what was said: the kind of frame or block, a
 * tool's name, a status or stop reason. A value is kept only if it also looks like a code (`codeLike`): a
 * free-text value under one of these names is content and is replaced like any other.
 */
const shapeKeys = new Set([
  'type',
  'subtype',
  'method',
  'role',
  'name',
  'status',
  'stop_reason',
  'phase',
  'kind',
  'object',
  'permissionMode',
  'apiKeySource',
  'service_tier',
  'rateLimitType',
  'overageStatus',
  'output_style',
  'error',
  'error_code',
  'code',
  // #67 H01: a refusal's fixed label (`reasoning_extraction`), in a stream event and in the harness's own notice;
  // its explanation is text and is replaced.
  'category',
  'api_refusal_category',
  // K4: how the harness ended (`prompt_too_long`) and the API's error class (`invalid_request_error`): fixed codes.
  'terminal_reason',
  'api_error_type',
]);
/** Field names whose values are identifiers: replaced by a stable pseudonym, so references still match. */
const idKeys = new Set([
  'id',
  'uuid',
  'tool_use_id',
  'parent_tool_use_id',
  'request_id',
  'requestId',
  'message_id',
  'item_id',
  'call_id',
  'threadId',
  'turnId',
  'responseId',
  // #67 H01: the refused message a harness's continuation names, the same pseudonym as that message's `id`.
  'refused_message_id',
]);
/**
 * The harness's own containers: the objects and lists whose fields are the stream's structure (a message,
 * its content blocks, a stream event and its delta, usage counters, a JSON-RPC notification's parameters).
 * Everything else that is an object or a list is opaque: a tool call's input, a tool's result, the
 * structured output, a list of denied tool calls, whatever a future frame adds. Inside an opaque value
 * nothing is shape: every string becomes its size, every number 0, every flag false, and every field name a
 * placeholder (a dictionary keyed by names is content too). Structure is an allowlist, so what is not known
 * to be shape is treated as content.
 */
const structuralKeys = new Set([
  'message',
  'event',
  'delta',
  'content_block',
  'content',
  'usage',
  'rate_limit_info',
  'cache_creation',
  'output_tokens_details',
  'server_tool_use',
  // #67 H01: a refusal's details beside its stop reason.
  'stop_details',
  'params',
  'item',
  'turn',
  'response',
  'tokenUsage',
  'total',
  'last',
  // #42: a Codex web search's action: its `type` (search, other, openPage...) is how a call is counted; the
  // query and queries under it are text and are replaced.
  'action',
]);
const fieldLike = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const codeLike = /^[A-Za-z0-9_.:/-]{1,80}$/;
const keyToken = /^\$key-\d+$/;
/** The CH-owned server and tool a go-v2 launch offers (`src/launch/submit.ts`): the client's own constants. */
const chServer = 'ch',
  chTool = 'mcp__ch__submit';
/** A tool the harness itself offers, or the CH one. Any other MCP tool names a server of the capturing machine. */
const offeredTool = (value: string) => codeLike.test(value) && (!value.startsWith('mcp__') || value === chTool);
const sized = (value: unknown): value is { $text: number } =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === 1 &&
  typeof (value as { $text?: unknown }).$text === 'number';
/** Whether the value under `name`, in a structural object `record`, is itself structure. */
const structural = (record: Record<string, unknown>, name: string) =>
  structuralKeys.has(name) &&
  // A tool result block's content is the tool's, whatever the block is called.
  !(name === 'content' && (record.type === 'tool_result' || String(record.type).endsWith('_tool_result')));

/** The fixture of a capture, given its lines. Nothing but shape survives: see `contentStrings`. */
export function shapeFixture(lines: readonly string[]): StreamFixture {
  const ids = new Map<string, string>();
  const pseudonym = (value: string) => {
    let known = ids.get(value);
    if (!known) ids.set(value, (known = `id-${ids.size + 1}`));
    return known;
  };
  let session: string | null = null,
    model: string | null = null,
    effort: string | null = null;
  const frames: unknown[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      frames.push(JSON.parse(line));
    } catch {
      frames.push({ $unparsable: Buffer.byteLength(line) });
    }
  }
  // The first frame that names them fixes the session, the model and the effort of the capture.
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') continue;
    const record = frame as Record<string, unknown>;
    if (session === null && typeof record.session_id === 'string') session = record.session_id;
    if (record.type === 'system' && record.subtype === 'init') {
      if (model === null && typeof record.model === 'string' && codeLike.test(record.model)) model = record.model;
      if (effort === null && typeof record.effort === 'string' && codeLike.test(record.effort)) effort = record.effort;
    }
  }
  const text = (value: string): Shaped => ({ $text: Buffer.byteLength(value) });
  const opaque = (value: unknown): Shaped => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return text(value);
    if (typeof value === 'number') return 0;
    if (typeof value === 'boolean') return false;
    if (Array.isArray(value)) return value.map(opaque);
    return Object.fromEntries(Object.values(value as object).map((item, at) => [`$key-${at + 1}`, opaque(item)]));
  };
  /** A string directly inside a structural object, under `key`. */
  const scalar = (value: string, key: string): Shaped => {
    // Only the capture's own session becomes the replay's; a frame of another session stays another.
    if (key === 'session_id') return value === session ? sessionToken : pseudonym(value);
    if (key === 'model') return value === model ? modelToken : codeLike.test(value) ? value : text(value);
    if (key === 'effort') return value === effort ? effortToken : codeLike.test(value) ? value : text(value);
    if (idKeys.has(key)) return pseudonym(value);
    // A name is a tool's wherever it appears (the inventory, a call block): another server's tool is not kept.
    if (key === 'name') return offeredTool(value) ? value : text(value);
    if (shapeKeys.has(key) && codeLike.test(value)) return value;
    return text(value);
  };
  const shape = (value: unknown): Shaped => {
    if (Array.isArray(value))
      return value.map((item) => (item && typeof item === 'object' ? shape(item) : opaque(item)));
    if (!value || typeof value !== 'object') return opaque(value);
    const record = value as Record<string, unknown>;
    if (typeof record.$unparsable === 'number') return { $unparsable: record.$unparsable };
    return Object.fromEntries(
      Object.entries(record).map(([name, item], at): [string, Shaped] => {
        if (!fieldLike.test(name)) return [`$key-${at + 1}`, opaque(item)];
        if (item === null || typeof item === 'number' || typeof item === 'boolean') return [name, item];
        if (typeof item === 'string') return [name, scalar(item, name)];
        // The tool inventory an adapter checks: the harness's own tools and the CH one.
        if (name === 'tools' && Array.isArray(item))
          return [name, item.map((tool) => (typeof tool === 'string' && offeredTool(tool) ? tool : opaque(tool)))];
        // The MCP inventory: the CH server is the client's own; any other belongs to the capturing machine.
        if (name === 'mcp_servers' && Array.isArray(item))
          return [
            name,
            item.map((server) =>
              server && typeof server === 'object' && (server as { name?: unknown }).name === chServer
                ? {
                    name: chServer,
                    status:
                      typeof (server as { status?: unknown }).status === 'string' &&
                      codeLike.test((server as { status: string }).status)
                        ? (server as { status: string }).status
                        : opaque((server as { status?: unknown }).status),
                  }
                : opaque(server)
            ),
          ];
        return [name, structural(record, name) ? shape(item) : opaque(item)];
      })
    );
  };
  return {
    format: streamFixtureFormat,
    bindings: { model: model === null ? null : modelToken, effort: effort === null ? null : effortToken },
    frames: frames.map((frame) => shape(frame)),
  };
}

/**
 * Everything in a fixture that is not shape, by the rules above: a string that is no token, pseudonym or
 * code under a shape name; inside an opaque value, any string, any field name that is not a placeholder, any
 * number but 0 and any flag but false; a field name of the harness that does not look like one. A fixture
 * made by `shapeFixture` has none (tested); this is the check that a fixture file holds no content.
 */
export function contentStrings(fixture: unknown): string[] {
  const found: string[] = [];
  const opaque = (value: unknown): void => {
    if (value === null || sized(value)) return;
    if (typeof value === 'string') found.push(value);
    else if (typeof value === 'number' ? value !== 0 : typeof value === 'boolean' ? value : false)
      found.push(String(value));
    else if (Array.isArray(value)) for (const item of value) opaque(item);
    else if (typeof value === 'object')
      for (const [name, item] of Object.entries(value as object)) {
        if (!keyToken.test(name)) found.push(name);
        opaque(item);
      }
  };
  const scalar = (value: string, key: string): boolean =>
    key === 'session_id'
      ? value === sessionToken || /^id-\d+$/.test(value)
      : key === 'model'
        ? value === modelToken || codeLike.test(value)
        : key === 'effort'
          ? value === effortToken || codeLike.test(value)
          : idKeys.has(key)
            ? /^id-\d+$/.test(value)
            : key === 'name'
              ? offeredTool(value)
              : shapeKeys.has(key) && codeLike.test(value);
  const shape = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) item && typeof item === 'object' && !sized(item) ? shape(item) : opaque(item);
      return;
    }
    if (!value || typeof value !== 'object') return opaque(value);
    const record = value as Record<string, unknown>;
    if (typeof record.$unparsable === 'number' && Object.keys(record).length === 1) return;
    for (const [name, item] of Object.entries(record)) {
      if (keyToken.test(name)) opaque(item);
      else if (!fieldLike.test(name)) {
        found.push(name);
        opaque(item);
      } else if (item === null || typeof item === 'number' || typeof item === 'boolean' || sized(item)) continue;
      else if (typeof item === 'string') {
        if (!scalar(item, name)) found.push(item);
      } else if (name === 'tools' && Array.isArray(item))
        for (const tool of item) typeof tool === 'string' && offeredTool(tool) ? undefined : opaque(tool);
      else if (name === 'mcp_servers' && Array.isArray(item))
        for (const server of item) {
          const own = server as { name?: unknown; status?: unknown };
          if (server && typeof server === 'object' && own.name === chServer && Object.keys(server).length === 2) {
            if (!(typeof own.status === 'string' && codeLike.test(own.status))) opaque(own.status);
          } else opaque(server);
        }
      else structural(record, name) ? shape(item) : opaque(item);
    }
  };
  const root = fixture as { format?: unknown; bindings?: { model?: unknown; effort?: unknown }; frames?: unknown };
  if (root.format !== streamFixtureFormat) found.push(String(root.format));
  if (![null, modelToken].includes(root.bindings?.model as never)) found.push(String(root.bindings?.model));
  if (![null, effortToken].includes(root.bindings?.effort as never)) found.push(String(root.bindings?.effort));
  if (Array.isArray(root.frames)) for (const frame of root.frames) shape(frame);
  else found.push('frames');
  return found;
}

/** A fixture's frames as the lines a harness would write, for a session, model and effort of the replay's own. */
export function replayLines(
  fixture: StreamFixture,
  bind: { session: string; model: string; effort: string }
): string[] {
  const expand = (value: Shaped): unknown => {
    if (value === sessionToken) return bind.session;
    if (value === modelToken) return bind.model;
    if (value === effortToken) return bind.effort;
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === 'object') {
      if ('$text' in value && typeof value.$text === 'number' && Object.keys(value).length === 1)
        return 'x'.repeat(value.$text);
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, expand(item as Shaped)]));
    }
    return value;
  };
  return fixture.frames.map((frame) =>
    frame && typeof frame === 'object' && !Array.isArray(frame) && '$unparsable' in frame
      ? '#'.repeat(Number((frame as { $unparsable: number }).$unparsable))
      : JSON.stringify(expand(frame))
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.argv[2];
  if (!file || process.argv.length !== 3) {
    process.stderr.write(
      'Usage: node scripts/stream-fixture.mts <stdout.ndjson>  (the fixture is written to standard output)\n'
    );
    process.exit(2);
  }
  const fixture = shapeFixture(fs.readFileSync(file, 'utf8').split('\n'));
  const left = contentStrings(fixture);
  if (left.length) {
    // Never reached for a fixture this tool built; a guard against a later change to its rules.
    process.stderr.write(`Refusing to write a fixture that still holds ${left.length} content string(s).\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(fixture)}\n`);
}
