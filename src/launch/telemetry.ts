// #110: the private telemetry of one execution, built only from its own local session directories (the usage ledger,
// the round-trip record, the harness provenance, the capture inventory and the archived harness stream), and sent
// best-effort after the service accepted the delivery. It holds no raw stream bytes, only their hashes; arguments are
// redacted (local roots become placeholders, a credential or a private input drops them) and cut to the contract bound.
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  telemetryLimits,
  telemetryPartSchema,
  type TelemetryExecution,
  type TelemetryResponse,
  type TelemetryToolCall,
} from '@coldharvest/contracts/go-v2';
import { containsDecodedText, containsEncodedText } from '../providers/private-text.ts';
import { publicationScanner, publicationTextCheck } from './publish/privacy.ts';
import { codexWebKind } from '../providers/codex-runtime.ts';
import { sandboxRuntimeRoot } from '../providers/codex-sandbox.ts';
import { budgetStatusRoot } from '../providers/budget-status.ts';
import { parseClaudeBashResult, parseCodexExecOutput } from '../providers/computation.ts';
import { harnessVersionPattern } from '../providers/types.ts';
import { roundTripFile, roundTripFormat, type RoundTripRecord } from '../providers/round-trips.ts';
import { captureNamePattern, digest, readCapture, readPrivate, writeExclusive } from '../providers/storage.ts';
import { usageLedgerFile, usageLedgerFormat, type LedgerReport } from '../providers/usage-ledger.ts';

/** One session of an execution: its first run, then each repair turn, in order. */
export interface TelemetrySession {
  readonly directory: string;
  /** Texts that must never leave the machine (credentials are matched by `credential`). */
  readonly privateTexts: readonly string[];
  /** The local credential check of an API-key session, when it has one. */
  readonly credential: ((text: string) => boolean) | null;
}
/** Local roots replaced by placeholders in every argument, longest first (each also by its resolved path). */
export interface TelemetryRoots {
  readonly home: string | null;
  readonly state: string | null;
  readonly temp: string | null;
  /** The system temporary directory and the native sandbox's runtime root under it, whatever TMPDIR says. */
  readonly systemTemp?: string | null;
  readonly sandbox?: string | null;
  /** The solves' private budget-status directory (it names the uid and each lane's token). */
  readonly budget?: string | null;
}
export interface ExecutionTelemetry {
  readonly execution: TelemetryExecution;
  readonly responses: readonly TelemetryResponse[];
  readonly toolCalls: readonly TelemetryToolCall[];
}
export const telemetryReceiptFile = 'telemetry-receipt.json';

const asRecord = (value: unknown): Record<string, any> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const outputText = (output: unknown): string =>
  typeof output === 'string'
    ? output
    : Array.isArray(output)
      ? output.map((part) => (typeof asRecord(part)?.text === 'string' ? part.text : '')).join('')
      : '';
/** A model name the contract's key text accepts, else null. */
const modelName = (value: unknown) =>
  typeof value === 'string' &&
  value.length <= 200 &&
  value.isWellFormed() &&
  /[^\p{White_Space}\p{Cc}\p{Cf}]/u.test(value)
    ? value
    : null;
const readJson = async (directory: string, name: string): Promise<unknown> => {
  try {
    return JSON.parse(await readPrivate(directory, name));
  } catch {
    return null;
  }
};

/**
 * What the archived stream says about one call: its kind (null until its request frame is seen), name, arguments, exit,
 * whether it failed, whether its result arrived, and the size of the result it returned.
 */
interface CallDetail {
  kind: TelemetryToolCall['kind'] | 'web' | null;
  ended: boolean;
  name: string | null;
  arguments: string | null;
  web: 'search' | 'fetch' | null;
  exitCode: number | null;
  failed: boolean | null;
  outputTruncated: boolean | null;
  outputBytes: number | null;
  /** Codex unified exec: the session a command keeps running in, or the one a poll continues. */
  session: string | null;
  /** A direct Codex `web.run` call: its request's arguments and category are authoritative. */
  direct: boolean;
}
const detail = (details: Map<string, CallDetail>, id: string): CallDetail => {
  let value = details.get(id);
  if (!value) {
    value = {
      kind: null,
      ended: false,
      name: null,
      arguments: null,
      web: null,
      exitCode: null,
      failed: null,
      outputTruncated: null,
      outputBytes: null,
      session: null,
      direct: false,
    };
    details.set(id, value);
  }
  return value;
};
const webArguments = (action: Record<string, any> | null): { web: 'search' | 'fetch' | null; text: string | null } => {
  const type = action?.type;
  if (type === 'search')
    return {
      web: 'search',
      text:
        typeof action!.query === 'string'
          ? action!.query
          : Array.isArray(action!.queries)
            ? action!.queries.join('\n')
            : null,
    };
  if (['open_page', 'find_in_page', 'openPage', 'findInPage', 'other'].includes(type))
    return { web: 'fetch', text: typeof action!.url === 'string' ? action!.url : null };
  return { web: null, text: null };
};
/** A direct Codex `web.run` call: its category from its arguments (as the adapter decides it), and its query or page. */
const directWeb = (argumentsText: unknown): { web: 'search' | 'fetch' | null; text: string | null } => {
  let web: 'search' | 'fetch' | null = null;
  try {
    web = codexWebKind(argumentsText);
  } catch {
    return { web: null, text: typeof argumentsText === 'string' ? argumentsText : null };
  }
  const args = asRecord(JSON.parse(argumentsText as string))!;
  const items = (key: string) => (Array.isArray(args[key]) ? (args[key] as Record<string, any>[]) : []);
  const text =
    web === 'search'
      ? items('search_query')
          .map((item) => item.q)
          .filter((q): q is string => typeof q === 'string')
          .join('\n')
      : ['open', 'find', 'click', 'screenshot']
          .flatMap((key) => items(key))
          .map((item) => item.ref_id ?? item.url)
          .filter((ref): ref is string => typeof ref === 'string')
          .join('\n');
  return { web, text: text || (argumentsText as string) };
};

/**
 * Reads the call details of one session's archived harness stream; frames it does not know are skipped. `damaged`:
 * a line is not a JSON object (a capture cut inside a frame), so the inventory may lack calls.
 */
export function streamCallDetails(
  harness: 'codex' | 'claude_code',
  stream: string
): { details: Map<string, CallDetail>; damaged: boolean; uncounted: boolean; unlisted: boolean } {
  const details = new Map<string, CallDetail>();
  const sessions = new Map<string, string>();
  const inventory = { commandItems: new Set<string>(), uncounted: false, unlisted: new Set<string>() };
  let damaged = false;
  for (const line of stream.split('\n')) {
    if (!line.trim()) continue;
    let frame: Record<string, any> | null = null;
    try {
      frame = asRecord(JSON.parse(line));
    } catch {}
    if (!frame) {
      damaged = true;
      continue;
    }
    if (harness === 'codex') codexFrame(details, sessions, frame, inventory);
    else claudeFrame(details, frame, inventory.unlisted);
  }
  const uncounted =
    inventory.uncounted || [...inventory.commandItems].some((id) => details.get(id)?.kind !== 'command');
  const unlisted = [...inventory.unlisted].some((id) => !details.get(id)?.kind);
  return { details, damaged, uncounted, unlisted };
}
function codexFrame(
  details: Map<string, CallDetail>,
  sessions: Map<string, string>,
  frame: Record<string, any>,
  inventory: { commandItems: Set<string>; uncounted: boolean; unlisted: Set<string> }
) {
  if (typeof frame.method !== 'string' || frame.id !== undefined) return;
  const item = asRecord(asRecord(frame.params)?.item);
  if (!item) return;
  // As the adapter accounts commands: a structured command item is a companion of the raw call with its ID, and a
  // local shell call has no raw call accounting at all (#110 R3).
  if ((frame.method === 'item/started' || frame.method === 'item/completed') && item.type === 'commandExecution') {
    if (typeof item.id === 'string') inventory.commandItems.add(item.id);
    else inventory.uncounted = true;
    return;
  }
  if (frame.method === 'rawResponseItem/completed' && item.type === 'local_shell_call') {
    inventory.uncounted = true;
    return;
  }
  // Tool calls made inside code mode are items of their own; this inventory lists only the raw calls (#110 R4).
  if ((frame.method === 'item/started' || frame.method === 'item/completed') && item.type === 'mcpToolCall') {
    inventory.unlisted.add(typeof item.id === 'string' ? item.id : '');
    return;
  }
  if ((frame.method === 'item/started' || frame.method === 'item/completed') && item.type === 'webSearch') {
    if (typeof item.id !== 'string') return;
    const call = detail(details, item.id);
    const web = webArguments(asRecord(item.action));
    call.kind = 'web';
    call.name ??= 'web_search';
    if (call.direct) {
      // The request's own arguments stay; the companion item only fills what they lacked (#110 R2).
      call.web ??= web.web;
      call.arguments ??= web.text ?? (typeof item.query === 'string' && item.query ? item.query : null);
    } else {
      call.web = web.web ?? call.web;
      call.arguments = web.text ?? (typeof item.query === 'string' && item.query ? item.query : call.arguments);
    }
    if (frame.method === 'item/completed') {
      call.ended = true;
      // The adapter counts a direct call's completion as success, and a built-in one with its results. Without them the
      // outcome is unknown: some routes report it only in the raw item's status (#110 R3).
      if (call.failed === null && (call.direct || Array.isArray(item.results))) call.failed = false;
      if (Array.isArray(item.results)) call.outputBytes = Buffer.byteLength(JSON.stringify(item.results));
    }
    return;
  }
  if (frame.method !== 'rawResponseItem/completed') return;
  if (item.type === 'web_search_call' && typeof item.id === 'string') {
    const call = detail(details, item.id);
    const web = webArguments(asRecord(item.action));
    call.kind = 'web';
    call.ended = true;
    call.name ??= 'web_search';
    call.web = web.web ?? call.web;
    call.arguments = web.text ?? call.arguments;
    if (item.status === 'completed') call.failed = false;
    else if (['failed', 'incomplete'].includes(item.status)) call.failed = true;
    return;
  }
  if (typeof item.call_id !== 'string') return;
  const call = detail(details, item.call_id);
  if (item.type === 'function_call') {
    call.name = typeof item.name === 'string' ? item.name : null;
    let args: Record<string, any> | null = null;
    try {
      args = asRecord(JSON.parse(String(item.arguments)));
    } catch {}
    if (item.namespace === 'web') {
      const web = directWeb(item.arguments);
      call.kind = 'web';
      call.direct = true;
      call.web = web.web ?? call.web;
      call.arguments = web.text ?? call.arguments;
      return;
    }
    call.arguments =
      item.name === 'exec_command' && typeof args?.cmd === 'string'
        ? args.cmd
        : item.name === 'write_stdin' && typeof args?.chars === 'string'
          ? args.chars
          : typeof item.arguments === 'string'
            ? item.arguments
            : null;
    call.kind =
      item.name === 'exec_command'
        ? 'command'
        : item.name === 'write_stdin'
          ? typeof args?.chars === 'string' && args.chars.length
            ? 'stdin'
            : 'empty_poll'
          : 'internal';
    if (item.name === 'write_stdin' && args?.session_id !== undefined && args.session_id !== null)
      call.session = String(args.session_id);
  } else if (item.type === 'custom_tool_call') {
    call.kind = 'internal';
    call.name = typeof item.name === 'string' ? item.name : null;
    call.arguments = typeof item.input === 'string' ? item.input : null;
  } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
    call.ended = true;
    const text = outputText(item.output);
    if (call.kind !== 'command' && call.kind !== 'stdin' && call.kind !== 'empty_poll') {
      call.outputBytes = Buffer.byteLength(text);
      return;
    }
    // The adapter's own reading of a unified-exec result (#110 R1): its exit, its running session and truncation.
    const result = parseCodexExecOutput(text, call.kind !== 'command');
    call.outputBytes = Buffer.byteLength(result.output);
    call.outputTruncated = result.truncated;
    if (call.kind === 'command') {
      if (result.session) {
        call.session = result.session;
        sessions.set(result.session, item.call_id);
      } else if (result.exitCode !== null) {
        call.exitCode = result.exitCode;
        call.failed = result.exitCode !== 0;
      }
    } else if (result.exitCode !== null && call.session) {
      // A poll that saw a yielded command exit reports that command's exit, not its own.
      const owner = details.get(sessions.get(call.session) ?? '');
      if (owner && owner.exitCode === null) {
        owner.exitCode = result.exitCode;
        owner.failed = result.exitCode !== 0;
      }
    }
  }
}
function claudeFrame(details: Map<string, CallDetail>, frame: Record<string, any>, unlisted: Set<string>) {
  // A tool use streamed before an interruption may never be assembled into an assistant frame (#110 R4).
  const event = frame.type === 'stream_event' ? asRecord(frame.event) : null;
  const block = event?.type === 'content_block_start' ? asRecord(event.content_block) : null;
  if (block?.type === 'tool_use' && typeof block.id === 'string') {
    unlisted.add(block.id);
    return;
  }
  const body = asRecord(frame.message);
  if (!body || !Array.isArray(body.content)) return;
  if (frame.type === 'assistant')
    for (const block of body.content) {
      if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue;
      const call = detail(details, block.id);
      const input = asRecord(block.input);
      call.name = typeof block.name === 'string' ? block.name : null;
      call.web = block.name === 'WebSearch' ? 'search' : block.name === 'WebFetch' ? 'fetch' : null;
      call.kind = block.name === 'Bash' ? 'command' : call.web ? 'web' : 'internal';
      call.arguments =
        block.name === 'Bash' && typeof input?.command === 'string'
          ? input.command
          : block.name === 'WebSearch' && typeof input?.query === 'string'
            ? input.query
            : block.name === 'WebFetch' && typeof input?.url === 'string'
              ? input.url
              : input
                ? JSON.stringify(input)
                : null;
    }
  else if (frame.type === 'user')
    for (const block of body.content) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const call = detail(details, block.tool_use_id);
      call.ended = true;
      call.failed = block.is_error === true;
      if (call.kind === 'command') {
        // The adapter's reading of a Bash result: an explicit exit code and truncation (#110 R1).
        const result = parseClaudeBashResult(block.content, block.is_error === true);
        call.exitCode = result.exitCode;
        call.outputTruncated = result.truncated;
        call.outputBytes = Buffer.byteLength(result.output);
      } else call.outputBytes = Buffer.byteLength(outputText(block.content));
    }
}

type Screened = Pick<TelemetrySession, 'privateTexts' | 'credential'>;
/** Built once per session (#110 R3): the publication scanner and every encoded spelling of its private texts. */
const screens = new WeakMap<readonly string[], { scan: (value: string) => void; needles: string[] }>();
/**
 * Whether a text must stay on the machine (#110 R2). It is checked as written and with its percent escapes decoded,
 * against: the private inputs, the session receipt and the account's provider keys (also in JSON-escaped and base64
 * spellings); the API-key credential, also in each base64 run decoded; and the publication scanner's credential
 * checks (key signatures, authorization headers and cookies, signed URLs). A text the scanner cannot inspect is
 * withheld too.
 */
function withheld(text: string, session: Screened): boolean {
  let screen = screens.get(session.privateTexts);
  if (!screen) {
    screen = {
      scan: publicationTextCheck(publicationScanner({ privateTexts: session.privateTexts, privateFileSha256: [] })),
      needles: [...new Set(session.privateTexts.flatMap((value) => [value, ...base64Spellings(value)]))],
    };
    screens.set(session.privateTexts, screen);
  }
  for (const view of percentViews(text).flatMap((value) => [value, unwrapped(value)])) {
    if (containsEncodedText(view, screen.needles)) return true;
    // The dispatch credential may no longer be among the account's keys: only its fingerprint check knows it.
    if (session.credential && [view, ...base64Decodings(view)].some((value) => session.credential!(value))) return true;
    try {
      screen.scan(view);
    } catch {
      return true;
    }
  }
  return false;
}
/**
 * The text with line breaks (real or escaped) and the whitespace around them removed between base64 characters, so a
 * wrapped encoding is screened whole (#110 R4).
 */
const unwrapped = (text: string) =>
  text.replace(/(?<=[A-Za-z0-9+/_=-])(?:[ \t]*(?:\r?\n|\\r\\n|\\n|\\r)[ \t]*)+(?=[A-Za-z0-9+/_-])/g, '');
/** Each base64 run of at least 16 characters decoded at every alignment, as UTF-8. */
function base64Decodings(text: string): string[] {
  const decoded: string[] = [];
  for (const [run] of text.matchAll(/[A-Za-z0-9+/_-]{16,}/g))
    for (let shift = 0; shift < 4; shift++)
      decoded.push(Buffer.from(run.slice(shift).replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'));
  return decoded;
}
/** The text, then each layer of its decodable percent escapes (a stray `%` stays as written). */
function percentViews(text: string): string[] {
  const views = [text];
  for (let depth = 0; depth < 4; depth++) {
    const decoded = views.at(-1)!.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%([0-9A-Fa-f]{2})/g, (escape, hex: string) =>
          Number.parseInt(hex, 16) < 0x80 ? String.fromCharCode(Number.parseInt(hex, 16)) : escape
        );
      }
    });
    if (decoded === views.at(-1)) break;
    views.push(decoded);
  }
  return views;
}
/** The base64 (standard and URL-safe) runs that encode `value` at each of the three byte alignments. */
function base64Spellings(value: string): string[] {
  const bytes = Buffer.from(value);
  if (bytes.length < 6) return [];
  const spellings: string[] = [];
  for (let shift = 0; shift < 3; shift++) {
    const encoded = Buffer.concat([Buffer.alloc(shift), bytes]).toString('base64');
    // Drop the characters that mix in the alignment padding or the unknown bytes after the value.
    const start = Math.ceil((shift * 4) / 3),
      end = Math.floor(((shift + bytes.length) * 4) / 3);
    const core = encoded.slice(start, end);
    if (core.length >= 6) spellings.push(core, core.replaceAll('+', '-').replaceAll('/', '_'));
  }
  return spellings;
}

/**
 * Placeholders for the local roots, then the contract's bound. An argument holding a private input, a session secret or
 * the credential is withheld whole, as is one that still names a local root in a spelling the replacement cannot
 * reach (URL- or base64-encoded, JSON-escaped).
 */
export function redactArguments(
  value: string | null,
  roots: TelemetryRoots,
  session: Screened,
  directory: string
): { arguments: string | null; argumentsTruncated: boolean } {
  if (value === null || withheld(value, session)) return { arguments: null, argumentsTruncated: false };
  const { replacements, pattern, attached, flattened } = localReplacements(roots, directory);
  const placeholders = new Map(replacements);
  // A lone surrogate (a JSON escape the stream carried) becomes U+FFFD: the request digest needs well-formed text.
  let text = value.toWellFormed();
  // A root is replaced only as a whole path segment run: `/tmp` in `/data/tmpfiles` or `/home/alice` in
  // `/home/alice2` is another path (#110 R2).
  if (pattern) text = text.replace(new RegExp(pattern, 'g'), (root) => placeholders.get(root)!);
  // A root left in a spelling the replacement cannot reach withholds the argument: escaped, percent-encoded or
  // base64, a private root attached to an option (`-I/home/alice`), or Claude Code's flattened project name.
  const leftover = (view: string) =>
    (pattern !== null && new RegExp(pattern).test(view)) ||
    (attached !== null && new RegExp(attached).test(view)) ||
    flattened.some((spelling) => view.includes(spelling));
  if (percentViews(text).some((view) => containsDecodedText(view, leftover)))
    return { arguments: null, argumentsTruncated: false };
  const cut = cutUtf8(text, telemetryLimits.argumentsBytes);
  return { arguments: cut, argumentsTruncated: cut.length < text.length };
}
interface LocalRoots {
  replacements: [string, string][];
  /** Every root as a whole path segment run, or null when there is none. */
  pattern: string | null;
  /** The private roots followed by a segment boundary, wherever they start. */
  attached: string | null;
  /** Flattened (`-home-alice`) and base64 spellings of the private roots. */
  flattened: string[];
}
const localRootCache = new Map<string, LocalRoots>();
/** Every spelling of every local root this execution could name, longest first, with its placeholder. */
function localReplacements(roots: TelemetryRoots, directory: string): LocalRoots {
  const named: [string | null, string, boolean][] = [
    [directory, '<execution>', true],
    [roots.state, '<state>', true],
    [roots.sandbox ?? null, '<sandbox>', true],
    [roots.budget ?? null, '<budget>', true],
    [roots.temp, '<tmp>', false],
    [roots.systemTemp ?? null, '<tmp>', false],
    [roots.home, '<home>', true],
  ];
  const key = JSON.stringify(named);
  const cached = localRootCache.get(key);
  if (cached) return cached;
  const systemTemp = resolved('/tmp');
  const spelled = new Map<string, string>();
  const privateSpellings = new Set<string>();
  const flattened = new Set<string>();
  for (const [root, placeholder, private_] of named) {
    if (typeof root !== 'string' || root.length < 2) continue;
    const real = resolved(root);
    const spellings = [root, real];
    // macOS: `/tmp` is `/private/tmp`; a root under either is named through both.
    for (const value of [root, real])
      if (value.startsWith(systemTemp + '/')) spellings.push('/tmp' + value.slice(systemTemp.length));
    for (const spelling of spellings) {
      if (!spelled.has(spelling)) spelled.set(spelling, placeholder);
      if (!private_ || spelling.length < 6) continue;
      privateSpellings.add(spelling);
      flattened.add(spelling.replace(/[^a-zA-Z0-9]/g, '-'));
      for (const encoded of base64Spellings(spelling)) flattened.add(encoded);
    }
  }
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alternatives = (values: Iterable<string>) =>
    [...values]
      .sort((a, b) => b.length - a.length)
      .map(escape)
      .join('|');
  const replacements = [...spelled].sort((a, b) => b[0].length - a[0].length);
  const value: LocalRoots = {
    replacements,
    pattern: replacements.length ? `(?<![A-Za-z0-9._~-])(?:${alternatives(spelled.keys())})(?![A-Za-z0-9._~-])` : null,
    attached: privateSpellings.size ? `(?:${alternatives(privateSpellings)})(?![A-Za-z0-9._~-])` : null,
    flattened: [...flattened],
  };
  localRootCache.set(key, value);
  return value;
}
const resolved = (root: string) => {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
};
/** The longest prefix of `text` within `bytes` of UTF-8, cut only between characters. */
export function cutUtf8(text: string, bytes: number): string {
  let used = 0,
    end = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    used += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (used > bytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}
/** A tool name within the contract's bound, cut only between characters; withheld like any other text. */
const toolName = (name: string | null, session: Screened) => {
  if (!name || withheld(name, session)) return null;
  const text = name.toWellFormed();
  let end = 0;
  for (const char of text) {
    if (end + char.length > telemetryLimits.nameChars) break;
    end += char.length;
  }
  return text.slice(0, end) || null;
};
const ledgerReason = /^[a-z][a-z0-9_]{0,63}$/;
/** An exit code the contract can carry, else unknown: one malformed header never discards the whole upload. */
const exitCode = (value: number | null) =>
  value !== null && Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31 && !Object.is(value, -0)
    ? value
    : null;
const nativeHarness = (value: unknown): 'codex' | 'claude_code' | null =>
  value === 'codex' ? 'codex' : value === 'claude' || value === 'claude_code' ? 'claude_code' : null;

/**
 * Builds the telemetry of one execution from its sessions' local files. A part whose source is missing is
 * `unavailable`; one the bounds or the record cut short is `partial`, with a reason key. Never throws for a missing or
 * unreadable file: that is what completeness reports.
 */
export async function buildExecutionTelemetry(
  sessions: readonly TelemetrySession[],
  roots: TelemetryRoots
): Promise<ExecutionTelemetry | null> {
  let harness: { name: 'codex' | 'claude_code'; version: string | null } | null = null;
  const rawStreams: TelemetryExecution['rawStreams'][number][] = [];
  const responses: TelemetryResponse[] = [];
  const toolCalls: TelemetryToolCall[] = [];
  const responseReasons = new Set<string>(),
    callReasons = new Set<string>(),
    retrievalReasons = new Set<string>();
  let responsesObserved = 0,
    callsObserved = 0,
    ledgers = 0,
    sources = 0,
    elapsed: number | null = 0,
    offset = 0;
  const retrieval = { searches: 0, fetches: 0, failedSearches: 0, failedFetches: 0 };
  for (const [index, session] of sessions.entries()) {
    const provenance = asRecord(await readJson(session.directory, 'harness.json'));
    const ledger = asRecord(await readJson(session.directory, usageLedgerFile)) as LedgerReport | null;
    const stored = asRecord(await readJson(session.directory, roundTripFile));
    const record = asRecord(stored?.record) as RoundTripRecord | null;
    // The harness: its provenance file, else what the ledger or round-trip record name (#110 R1: the provenance
    // file is best-effort and may be missing after a stop).
    const name =
      nativeHarness(provenance?.harness) ??
      nativeHarness(ledger?.format === usageLedgerFormat ? ledger.harness : null) ??
      nativeHarness(record?.format === roundTripFormat ? record.harness : null);
    if (!name || (harness && harness.name !== name)) {
      responseReasons.add('session_unidentified');
      callReasons.add('session_unidentified');
      retrievalReasons.add('session_unidentified');
      elapsed = null;
      continue;
    }
    // The version that ran the request (the initialized app-server's), else the probe's, else the one the outcome
    // recorded before its best-effort provenance write (#110 R2).
    const saved = asRecord(await readJson(session.directory, 'outcome.json'));
    const sessionElapsed = (timedMs: unknown) =>
      count(timedMs) ?? count(asRecord(asRecord(saved?.outcome)?.profile)?.elapsedMs);
    const version =
      [provenance?.initializedVersion, provenance?.version, asRecord(saved?.outcome)?.harnessVersion].find(
        (value): value is string => typeof value === 'string' && harnessVersionPattern.test(value)
      ) ?? null;
    harness ??= { name, version };
    if (harness.version === null && version !== null) harness = { ...harness, version };

    // Raw stream references, from the capture inventory the outcome bound when it was saved.
    const captures = (Array.isArray(saved?.captures) ? saved.captures : [])
      .map(asRecord)
      .filter(
        (value): value is { name: string; sha256: string; byteLength: number } =>
          !!value &&
          typeof value.name === 'string' &&
          captureNamePattern.test(value.name) &&
          typeof value.sha256 === 'string' &&
          /^[0-9a-f]{64}$/.test(value.sha256) &&
          count(value.byteLength) !== null
      );
    for (const value of captures) {
      const named = index === 0 ? value.name : `repair-${index}-${value.name}`;
      if (rawStreams.length >= telemetryLimits.rawStreams || named.length > 64) {
        callReasons.add('raw_streams_over_bound');
        continue;
      }
      rawStreams.push({ name: named, sha256: value.sha256, byteLength: value.byteLength });
    }

    // Responses, from the usage ledger, with the ledger's own account of what its inventory may lack.
    if (ledger?.format === usageLedgerFormat && Array.isArray(ledger.responses)) {
      ledgers++;
      for (const reason of Array.isArray(ledger.reasons) ? ledger.reasons : [])
        if (typeof reason === 'string' && ledgerReason.test(reason)) {
          responseReasons.add(reason);
          // A capture the ledger found incomplete may lack calls as well as responses.
          if (reason === 'capture_incomplete') {
            callReasons.add(reason);
            retrievalReasons.add(reason);
          }
        }
      if (!ledger.terminal) responseReasons.add('no_terminal');
      for (const entry of [...ledger.responses].sort((a, b) => a.sequence - b.sequence)) {
        responsesObserved++;
        if (responses.length >= telemetryLimits.responses) continue;
        const usage = entry.usage ?? {};
        const tokens = {
          input: count(usage.input),
          cacheRead: count(usage.cacheRead),
          cacheWrite: count(usage.cacheWrite),
          output: count(usage.output),
          reasoning: count(usage.reasoning),
        };
        // Counts that contradict each other are sent as unknown, never as a contradiction (#110 R1).
        let consistent = true;
        if (tokens.output !== null && tokens.reasoning !== null && tokens.reasoning > tokens.output) {
          tokens.reasoning = null;
          consistent = false;
        }
        if (tokens.input !== null && (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0) > tokens.input) {
          tokens.cacheRead = null;
          tokens.cacheWrite = null;
          consistent = false;
        }
        if (!consistent) responseReasons.add('inconsistent_usage');
        const model = modelName(entry.model);
        responses.push({
          sequence: responses.length,
          model: model !== null && withheld(model, session) ? null : model,
          tokens,
          complete: entry.complete === true && consistent,
        });
      }
    } else responseReasons.add('ledger_missing');

    // Tool calls: the round-trip record (solves) times each call; the archived stream names it, gives its arguments,
    // exit and result. A session with no round-trip record lists its calls from the stream alone, without times. The
    // stream is read only when its bytes are the ones the outcome's inventory bound (#110 R1).
    const timed = record?.format === roundTripFormat && Array.isArray(record.calls);
    let details: Map<string, CallDetail> | null = null;
    const bound = captures.find((value) => value.name === 'stdout.ndjson');
    try {
      const bytes = await readCapture(session.directory, 'stdout.ndjson');
      if (!bound || bytes.length !== bound.byteLength || digest(bytes) !== bound.sha256)
        callReasons.add('stream_mismatch');
      else {
        const read = streamCallDetails(name, bytes.toString('utf8'));
        details = read.details;
        // A damaged frame may have been a call: the inventory is not exhaustive (#110 R2).
        if (read.damaged) {
          callReasons.add('stream_damaged');
          retrievalReasons.add('stream_damaged');
        }
        if (read.uncounted) callReasons.add('commands_unaccounted');
        if (read.unlisted) {
          callReasons.add('calls_unlisted');
          retrievalReasons.add('calls_unlisted');
        }
      }
    } catch {
      callReasons.add('stream_unavailable');
    }
    if (!timed && !details) {
      callReasons.add('round_trips_missing');
      retrievalReasons.add('round_trips_missing');
      // Missing call evidence does not invalidate the execution clock.
      const known = sessionElapsed(null);
      if (known === null) elapsed = null;
      else {
        if (elapsed !== null) elapsed += known;
        offset += known;
      }
      continue;
    }
    sources++;
    const calls: { id: string; kind: CallDetail['kind']; startMs: unknown; endMs: unknown; outputBytes: unknown }[] =
      timed
        ? record.calls
        : [...details!].flatMap(([id, call]) =>
            call.kind ? [{ id, kind: call.kind, startMs: null, endMs: null, outputBytes: null }] : []
          );
    if (!timed) callReasons.add('round_trips_missing');
    else if (record.omittedCalls > 0) {
      // Calls past the record's capacity are counted, but whether any was a search or fetch is unknown.
      callReasons.add('round_trip_capacity');
      retrievalReasons.add('round_trip_capacity');
      callsObserved += record.omittedCalls;
    }
    for (const call of calls) {
      callsObserved++;
      const found = details?.get(call.id);
      const kind: TelemetryToolCall['kind'] =
        call.kind === 'web'
          ? found?.web === 'search'
            ? 'web_search'
            : found?.web === 'fetch'
              ? 'web_fetch'
              : 'other'
          : (call.kind ?? 'other');
      if (call.kind === 'web') {
        if (kind === 'other') retrievalReasons.add('web_category_unknown');
        else {
          if (found?.failed == null) retrievalReasons.add('retrieval_outcome_unknown');
          const failed = found?.failed === true ? 1 : 0;
          if (kind === 'web_search') {
            retrieval.searches++;
            retrieval.failedSearches += failed;
          } else {
            retrieval.fetches++;
            retrieval.failedFetches += failed;
          }
        }
      }
      if (toolCalls.length >= telemetryLimits.toolCalls) continue;
      const start = count(call.startMs),
        end = count(call.endMs);
      const startMs = start === null ? null : start + offset,
        endMs = end === null || start === null || end < start ? null : end + offset;
      toolCalls.push({
        sequence: toolCalls.length,
        kind,
        name: toolName(found?.name ?? null, session),
        ...redactArguments(found?.arguments ?? null, roots, session, session.directory),
        exitCode: exitCode(found?.exitCode ?? null),
        startMs,
        endMs,
        outputBytes: count(call.outputBytes) ?? found?.outputBytes ?? null,
        outputTruncated: found?.outputTruncated ?? null,
        failed: found?.failed ?? null,
        // The call's end was observed: timed by the record, or its result frame read from the stream.
        complete: timed ? endMs !== null : found?.ended === true,
      });
    }
    // The session's duration: the round-trip record's, else the one its outcome observed.
    const known = timed ? count(record.elapsedMs) : sessionElapsed(null);
    if (known === null) elapsed = null;
    else {
      if (elapsed !== null) elapsed += known;
      offset += known;
    }
  }
  if (!harness) return null;
  const omittedResponses = responsesObserved - responses.length,
    omittedCalls = callsObserved - toolCalls.length;
  if (omittedResponses > 0) responseReasons.add('responses_over_bound');
  if (omittedCalls > 0) callReasons.add('tool_calls_over_bound');
  const completeness = (available: boolean, reasons: Set<string>) =>
    !available ? ('unavailable' as const) : reasons.size ? ('partial' as const) : ('complete' as const);
  const reasons = (values: Set<string>) => [...values].sort().slice(0, telemetryLimits.reasons);
  return {
    execution: {
      harness,
      rawStreams,
      responses: {
        observed: responsesObserved,
        omitted: omittedResponses,
        completeness: completeness(ledgers > 0, responseReasons),
        reasons: reasons(responseReasons),
      },
      toolCalls: {
        observed: callsObserved,
        omitted: omittedCalls,
        completeness: completeness(sources > 0, callReasons),
        reasons: reasons(callReasons),
      },
      retrieval: { ...retrieval, completeness: completeness(sources > 0, retrievalReasons) },
      elapsedMs: elapsed,
    },
    responses,
    toolCalls,
  };
}

/** The upload parts of one execution's telemetry, in the order the service accepts them. */
export function telemetryParts(telemetry: ExecutionTelemetry) {
  const parts = [{ kind: 'execution' as const, execution: telemetry.execution }];
  const chunks = <T>(rows: readonly T[], size: number) =>
    Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));
  return [
    ...parts,
    ...chunks(telemetry.responses, telemetryLimits.responsesPerPart).map((rows) => ({
      kind: 'responses' as const,
      rows,
    })),
    ...chunks(telemetry.toolCalls, telemetryLimits.toolCallsPerPart).map((rows) => ({
      kind: 'tool_calls' as const,
      rows,
    })),
  ].map((part) => telemetryPartSchema.parse(part));
}

/** The local roots of this process: the state directory, the temporary directory and home. */
export function localTelemetryRoots(env: Readonly<NodeJS.ProcessEnv> = process.env): TelemetryRoots {
  const absolute = (value: string | undefined) => (value && path.isAbsolute(value) ? path.resolve(value) : null);
  return {
    home: absolute(env.HOME) ?? absolute(os.homedir()),
    state: absolute(env.XDG_STATE_HOME) ?? (absolute(env.HOME) ? path.join(env.HOME!, '.local', 'state') : null),
    temp: absolute(env.TMPDIR) ?? absolute(os.tmpdir()),
    // The lexical spelling: its resolved one is added where roots are spelled.
    systemTemp: '/tmp',
    sandbox: sandboxRuntimeRoot(),
    budget: budgetStatusRoot(),
  };
}

/**
 * Sends one execution's telemetry once, after its delivery was accepted. Best-effort: any failure is swallowed and
 * leaves the research outcome as it is; a local receipt in the first session's directory prevents sending it again.
 */
export async function sendExecutionTelemetry(
  send: (part: ReturnType<typeof telemetryParts>[number], index: number) => Promise<unknown>,
  sessions: readonly TelemetrySession[],
  roots: TelemetryRoots = localTelemetryRoots()
): Promise<'sent' | 'already_sent' | 'unavailable' | 'failed'> {
  const first = sessions[0];
  if (!first) return 'unavailable';
  try {
    if ((await readJson(first.directory, telemetryReceiptFile)) !== null) return 'already_sent';
    const telemetry = await buildExecutionTelemetry(sessions, roots);
    if (!telemetry) return 'unavailable';
    const parts = telemetryParts(telemetry);
    for (const [index, part] of parts.entries()) await send(part, index);
    await writeExclusive(
      first.directory,
      telemetryReceiptFile,
      JSON.stringify({
        parts: parts.length,
        responses: telemetry.responses.length,
        toolCalls: telemetry.toolCalls.length,
      })
    );
    return 'sent';
  } catch {
    return 'failed';
  }
}
