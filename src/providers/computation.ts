// Solve computation evidence and observed budgets (#15 C05). Both native harnesses report a command only
// as model-visible tool traffic, so the client records each command's text, scratch-relative cwd, exit
// status, duration and bounded combined output, enforces the pinned limits by observation, and retains
// produced scratch files (bounded, hashed) as private evidence for upload with the computation log.
import * as fs from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  canonicalTransportJson,
  commandTextBytes,
  compareEvidencePaths,
  computationLogCapacity,
  computationLogV4Capacity,
  observedFileLowerBound,
  type FileAccounting,
  type FileDiagnostics,
  safeRelativePathSchema,
  transportPathKey,
  type ExecutionProfile,
} from '@coldharvest/contracts/go-v1';
import { ProviderError, type ScratchFile } from './types.ts';
import { containsEncodedText } from './private-text.ts';
import { publishImmutable, syncDirectory } from '../persistence/atomic-file.ts';
import {
  directoryHandlePath,
  resourceForkBytes,
  unreadableFileForkBytes,
  supportsDirectoryHandles,
} from '../persistence/directory-handle.ts';
import { commandAllowanceProfile, fileBudgetProfile, reliableProfile } from './profile-format.ts';

export type ComputationBudget = 'commands' | 'command_wall_time' | 'scratch_bytes' | 'output_bytes' | 'files';
type Capability = NonNullable<Extract<ExecutionProfile, { computation: unknown }>['computation']>;
type Limits = Capability['limits'];

export interface RecordedCommand {
  readonly sequence: number;
  // At most commandTextBytes of UTF-8; the complete text is described by commandBytes/commandSha256.
  readonly command: string;
  readonly commandTruncated: boolean;
  readonly commandBytes: number;
  readonly commandSha256: string;
  // The same fields for the complete text with host paths tokenized, when that differs.
  readonly shown?: PublicCommand;
  readonly cwd: string | null;
  exitCode: number | null;
  durationMs: number | null;
  output: string;
  truncated: boolean;
  completed: boolean;
}
export interface RetainedFile {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly root?: 'research' | 'runtime';
}
// Host locations this client chose for the sandbox (and the account home that contains them). Ordinary
// pwd output, tracebacks and absolute commands repeat them; public derivatives replace each exact
// occurrence with its token while the private record keeps the original bytes.
export interface HostPath {
  readonly value: string;
  readonly token: '<scratch>' | '<runtime>' | '<runtime-root>' | '<scratch-name>' | '~' | '@';
}
type PublicCommand = Pick<RecordedCommand, 'command' | 'commandTruncated' | 'commandBytes' | 'commandSha256'>;
// Private record written beside the receipt; the uploaded log is derived from it at transfer.
export interface ComputationRecord {
  // v3 (#46 Amendment 1): a go-v1.8 file-budget record (v2 fields; up to salvageFiles retained within retainedBytes).
  // v4 (#48): a go-v1.9 command-allowance record (v3 fields; up to 512 retained command records).
  readonly format:
    | 'coldharvest-computation-record-v1'
    | 'coldharvest-computation-record-v2'
    | 'coldharvest-computation-record-v3'
    | 'coldharvest-computation-record-v4';
  readonly fileAccounting?: FileAccounting;
  readonly unaccountedCommands?: boolean;
  readonly commands: readonly Omit<RecordedCommand, 'completed'>[];
  readonly omittedCommands: number;
  readonly files: readonly RetainedFile[];
  readonly omittedFiles: { unsafePath: number; fileLimit: number; sizeLimit: number };
  /** Final research-root omission relevant to the Lean project, on formalizer captures only. */
  readonly verificationSourceOmission?: keyof ComputationRecord['omittedFiles'] | null;
  readonly privateEcho?: boolean;
  readonly unrepresentableCommands?: boolean;
  // Required for any public log: a record without it is published only privately.
  readonly hostPaths?: readonly HostPath[];
  // The original inventory could not be completed; later survivors cannot replace that snapshot.
  readonly captureIncomplete?: boolean;
  // A command still carried a host spelling after literal tokenization (for example JSON-escaped).
  readonly encodedHostPath?: boolean;
  // Issue 28 B04, v2 only: bounded aggregates of the live peak, the first live observation over a
  // limit, and the final capture. Private evidence; each binds its own inventory, never an exemption.
  readonly fileDiagnostics?: RecordedFileDiagnostics;
}
/** Records carrying file accounting, provenance roots and diagnostics: v2, the go-v1.8 v3 and the go-v1.9 v4. */
export const accountedRecord = (record: Pick<ComputationRecord, 'format'>): boolean =>
  record.format === 'coldharvest-computation-record-v2' ||
  record.format === 'coldharvest-computation-record-v3' ||
  record.format === 'coldharvest-computation-record-v4';
/** Records with the go-v1.8 file-budget capture rules (salvage within retained bytes): v3 and v4. */
export const salvageRecord = (record: Pick<ComputationRecord, 'format'>): boolean =>
  record.format === 'coldharvest-computation-record-v3' || record.format === 'coldharvest-computation-record-v4';

/**
 * Traversal bounds (#46 Amendment 1). A go-v1.8 file-budget profile (its limits carry `salvageFiles`) may visit 8,192
 * entries, directories included, so neither its live limit (2,048) nor salvage capture (4,096 files with their
 * directories) is cut short by the walk itself. Earlier profiles keep 4,096.
 */
/** The cleanup allowance (capture, runtime retirement) of a go-v1.8 file-budget profile. */
export const fileBudgetCleanupMs = 600_000;
export const legacyTraversalEntries = 4096;
export const fileBudgetTraversalEntries = 8192;
type BudgetLimits = { readonly salvageFiles?: number; readonly retainedBytes?: number };
export const traversalEntries = (limits: BudgetLimits): number =>
  limits.salvageFiles === undefined ? legacyTraversalEntries : fileBudgetTraversalEntries;

export interface RecordedFileDiagnostics {
  readonly livePeak: FileDiagnostics | null;
  readonly liveOverrun: FileDiagnostics | null;
  readonly finalCapture: FileDiagnostics | null;
}

// Worst-case JSON escaping of output and command text, plus bounded record metadata. A go-v1.9 v4 record keeps up to 512
// command records (twice the earlier 256) beside the same output and file bounds, so the read bound grows with it.
export const computationRecordBytes = 192 * 1024 * 1024;

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
// Digest of the tokenized sandbox configuration bound in the acknowledged input (no host paths).
export const sandboxProfileSha256 = (configuration: unknown): string => sha256(canonicalTransportJson(configuration));
// The longest prefix of `text` whose UTF-8 encoding fits `bytes`, never splitting a character.
export function utf8Prefix(text: string, bytes: number): string {
  const encoded = Buffer.from(text);
  if (encoded.length <= bytes) return encoded.toString('utf8');
  let end = bytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return encoded.subarray(0, end).toString('utf8');
}
const hostTokens: readonly HostPath['token'][] = [
  '<scratch>',
  '<runtime>',
  '<runtime-root>',
  '<scratch-name>',
  '~',
  '@',
];
// Every spelling of the sandbox locations the client can know: as created, resolved through links,
// and Claude Code's runtime project name (each non-alphanumeric character as `-`), plus the shared
// runtime root whose name encodes the uid. Longest first, so a scratch path is never split by the home
// that contains it. A token is never longer than its value, so public output stays within its bounds.
export async function sandboxHostPaths(
  locations: {
    readonly scratch: string;
    readonly runtime?: string | undefined;
    readonly runtimeRoot?: string;
    readonly status?: string | undefined;
    readonly verificationToolchain?: { readonly directory: string };
  },
  homes: readonly (string | undefined)[]
): Promise<HostPath[]> {
  const spellings = async (value: string | undefined) =>
    value && path.isAbsolute(value) ? [value, await fs.realpath(value).catch(() => value)] : [];
  const scratch = await spellings(locations.scratch);
  const candidates: HostPath[] = [
    ...scratch.map((value) => ({ value, token: '<scratch>' as const })),
    ...scratch.flatMap((value) => [
      { value: value.replace(/[^a-zA-Z0-9]/g, '-'), token: '<scratch-name>' as const },
      { value: value.replaceAll('/', '-'), token: '<scratch-name>' as const },
    ]),
    ...(await spellings(locations.runtime)).flatMap((value) => [
      { value, token: '<runtime>' as const },
      { value: path.dirname(value), token: '<runtime-root>' as const },
    ]),
    ...(await spellings(locations.runtimeRoot)).map((value) => ({ value, token: '<runtime-root>' as const })),
    ...(await spellings(locations.verificationToolchain?.directory)).map((value) => ({ value, token: '@' as const })),
    // Issue 28 B05: the budget status directory names the uid and an unguessable lane token.
    ...(await spellings(locations.status && path.dirname(locations.status))).map((value) => ({
      value,
      token: '@' as const,
    })),
    ...(await Promise.all(homes.map(spellings))).flat().map((value) => ({ value, token: '~' as const })),
  ];
  // dirname/../ substitutions expose private account and invocation ancestors without reading
  // outside the sandbox. Protect private ancestors below shared top-level directories too, including external XDG paths and
  // Claude's flattened project-name spellings. @ is an opaque host ancestor, never a real home.
  for (const value of candidates.filter((entry) => path.isAbsolute(entry.value)).map((entry) => entry.value)) {
    for (
      let parent = path.dirname(value);
      path.dirname(parent) !== path.parse(parent).root;
      parent = path.dirname(parent)
    ) {
      candidates.push(
        { value: parent, token: '@' },
        { value: parent.replace(/[^a-zA-Z0-9]/g, '-'), token: '@' },
        { value: parent.replaceAll('/', '-'), token: '@' }
      );
    }
  }
  const paths = new Map<string, HostPath>();
  for (const entry of candidates)
    if (
      entry.value !== path.parse(entry.value).root &&
      Buffer.byteLength(entry.value) >= Buffer.byteLength(entry.token) &&
      !paths.has(entry.value)
    )
      paths.set(entry.value, entry);
  return [...paths.values()].sort((a, b) => Buffer.byteLength(b.value) - Buffer.byteLength(a.value));
}
export const validHostPaths = (value: unknown): value is readonly HostPath[] =>
  Array.isArray(value) &&
  value.length <= 128 &&
  value.every(
    (entry) =>
      entry &&
      typeof entry.value === 'string' &&
      entry.value.length > 0 &&
      Buffer.byteLength(entry.value) <= 4096 &&
      hostTokens.includes(entry.token) &&
      Buffer.byteLength(entry.value) >= Buffer.byteLength(entry.token)
  );
// Detect escaped paths BEFORE replacing literal ancestors: replacing a literal /srv/state prefix
// in /srv/state/\\u0061ccount would otherwise hide the longer encoded path from the final check.
export function hasEncodedHostPath(text: string, paths: readonly HostPath[]): boolean {
  const short: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
  for (let depth = 0; depth < 16; depth++) {
    const changed: number[] = [];
    let removed = 0;
    const decoded = text.replace(/\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (escape, offset: number) => {
      changed.push(offset - removed);
      removed += escape.length - 1;
      return escape[1] === 'u' ? String.fromCharCode(parseInt(escape.slice(2), 16)) : short[escape[1]!]!;
    });
    if (decoded === text) return false;
    for (const { value } of paths) {
      for (let at = decoded.indexOf(value); at !== -1; at = decoded.indexOf(value, at + value.length)) {
        let left = 0,
          right = changed.length;
        while (left < right) {
          const middle = (left + right) >>> 1;
          if (changed[middle]! < at) left = middle + 1;
          else right = middle;
        }
        if (changed[left] !== undefined && changed[left]! < at + value.length) return true;
      }
    }
    text = decoded;
  }
  return true; // unstable deep encodings stay private
}
export function protectHostText(text: string, paths: readonly HostPath[]): string {
  if (!paths.length) return text;
  const ordered = [...paths].sort((a, b) => b.value.length - a.value.length);
  const replacements = new Map(ordered.map(({ value, token }) => [value, token]));
  // Match the original text once: a suffix such as /tmp after <scratch> is relative to that
  // token, not another absolute host path that should be replaced in a second pass.
  const pattern = ordered.map(({ value }) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return text.replace(new RegExp(pattern, 'g'), (value) => replacements.get(value)!);
}
// Produced files keep their exact length and offsets, so length-prefixed binary data (serialized
// objects, compiled code with source paths) stays structurally intact: each spelling becomes its token
// padded with `/` (repeated separators name the same path) or `-` inside a runtime project name.
export function protectHostBytes(bytes: Buffer, paths: readonly HostPath[]): Buffer {
  let shown: Buffer | undefined;
  let occupied: Buffer | undefined;
  for (const { value, token } of [...paths].sort((a, b) => Buffer.byteLength(b.value) - Buffer.byteLength(a.value))) {
    const needle = Buffer.from(value);
    if (bytes.indexOf(needle) === -1) continue;
    const filler = token === '<scratch-name>' ? '-' : '/';
    const replacement = Buffer.from(token + filler.repeat(needle.length - Buffer.byteLength(token)));
    shown ??= Buffer.from(bytes);
    occupied ??= Buffer.alloc(bytes.length);
    for (let found = bytes.indexOf(needle); found !== -1; found = bytes.indexOf(needle, found + needle.length)) {
      if (occupied.subarray(found, found + needle.length).includes(1)) continue;
      replacement.copy(shown, found);
      occupied.fill(1, found, found + needle.length);
    }
  }
  return shown ?? bytes;
}
// Provider truncation keeps a head and tail around a marker, and a bounded prefix ends anywhere. A cut
// inside a host path leaves fragments no exact spelling matches: drop a trailing prefix before each cut
// and a leading suffix after each marker, literal or escaped. Fragments under three characters reveal nothing.
const truncationMarkers =
  /(?:\u2026|\.\.\.)\d+ tokens truncated(?:\u2026|\.\.\.)|\.\.\. \[\d+ characters truncated\] \.\.\.|\n\.\.\.\n(?=<\/persisted-output>)/g;
function partial(text: string, value: string, side: 'head' | 'tail'): number {
  for (let length = Math.min(value.length - 1, text.length); length >= 3; length--)
    if (side === 'tail' ? text.endsWith(value.slice(0, length)) : text.startsWith(value.slice(-length))) return length;
  return 0;
}
// JSON-style escapes, one layer at a time, as containsEncodedText decodes them.
function unescaped(text: string): string {
  const short: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
  for (let depth = 0; depth < 16; depth++) {
    const decoded = text.replace(/\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (escape) =>
      escape[1] === 'u' ? String.fromCharCode(parseInt(escape.slice(2), 16)) : short[escape[1]!]!
    );
    if (decoded === text) break;
    text = decoded;
  }
  return text;
}
const tokenDelimiter = /[\s"'`]/;
function fragment(text: string, paths: readonly HostPath[], side: 'head' | 'tail'): number {
  let longest = 0;
  for (const { value } of paths) longest = Math.max(longest, partial(text, value, side));
  // An escaped spelling (for example JSON `\/`) cut at the edge matches no literal prefix. Drop the whole
  // edge token (up to whitespace or a quote) when its decoded form carries a host-path fragment.
  let at = side === 'tail' ? text.length : 0;
  if (side === 'tail') while (at > 0 && !tokenDelimiter.test(text[at - 1]!)) at--;
  else while (at < text.length && !tokenDelimiter.test(text[at]!)) at++;
  const edge = side === 'tail' ? text.slice(at) : text.slice(0, at);
  if (edge.includes('\\')) {
    const decoded = unescaped(side === 'tail' ? edge.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, '') : edge);
    if (paths.some(({ value }) => decoded.includes(value) || partial(decoded, value, side) > 0))
      longest = Math.max(longest, edge.length);
  }
  return longest;
}
export function withoutPartialHostPaths(text: string, paths: readonly HostPath[], cutAtEnd: boolean): string {
  const pieces = text.split(new RegExp(`(${truncationMarkers.source})`));
  return pieces
    .map((piece, index) => {
      if (index % 2) return piece; // the marker itself
      const start = index > 0 ? fragment(piece, paths, 'head') : 0;
      const end = index < pieces.length - 1 || cutAtEnd ? fragment(piece.slice(start), paths, 'tail') : 0;
      return piece.slice(start, piece.length - end);
    })
    .join('');
}

// `<scratch>` or a safe relative path below it; anything else has no portable representation.
export function scratchToken(scratch: string, directory: unknown): string | null {
  if (directory === undefined || directory === null || directory === '') return '<scratch>';
  if (typeof directory !== 'string') return null;
  const resolved = path.resolve(scratch, directory);
  if (resolved === scratch) return '<scratch>';
  const relative = path.relative(scratch, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  const posix = relative.split(path.sep).join('/');
  return safeRelativePathSchema.safeParse(posix).success ? `<scratch>/${posix}` : null;
}

export class ComputationRecorder {
  readonly limits: Limits;
  readonly reliability: boolean;
  private livePeak: FileAccounting['livePeak'] = null;
  private fileAccounting: FileAccounting | undefined;
  private readonly diagnostics: { -readonly [K in keyof RecordedFileDiagnostics]: RecordedFileDiagnostics[K] } = {
    livePeak: null,
    liveOverrun: null,
    finalCapture: null,
  };
  private readonly retained: RecordedCommand[] = [];
  private readonly calls = new Map<string, RecordedCommand | null>();
  private readonly sessions = new Map<string, RecordedCommand | null>();
  private started = 0;
  private outputBytes = 0;
  private scratchBytes: number | null = null;
  private producedFiles: number | null = null;
  // The largest proven over-limit live observations: a smaller final inventory never erases them.
  private overBytes = 0;
  private overFiles = 0;
  private privateEcho = false;
  private unrepresentableCommands = false;
  private unaccountedCommands = false;
  private readonly outputTails = new Map<string, string>();
  private readonly yielded = new Set<RecordedCommand>();
  private readonly privateTexts: readonly string[];
  private hostPaths: readonly HostPath[] = [];
  private encodedHostPath = false;
  budget: ComputationBudget | null = null;
  private wallOverrun = false;
  private readonly fileBudget: boolean;
  // go-v1.9 (#48): a command-allowance record retains up to 512 command records (log v4); earlier ones 256.
  private readonly commandAllowance: boolean;
  private readonly commandCapacity: number;

  constructor(profile: ExecutionProfile, privateTexts: readonly string[] = []) {
    const computation = 'computation' in profile ? profile.computation : null;
    if (!computation) throw new ProviderError('unsupported_capability', 'sandboxed computation profile');
    this.limits = computation.limits;
    this.reliability = reliableProfile(profile);
    this.fileBudget = fileBudgetProfile(profile);
    this.commandAllowance = commandAllowanceProfile(profile);
    // Commands started past the allowance (for example in parallel before the stop) stay as truthful overrun evidence
    // up to this capacity; beyond it they are counted as omitted, never silently dropped.
    this.commandCapacity = this.commandAllowance ? computationLogV4Capacity.commands : computationLogCapacity.commands;
    this.privateTexts = privateTexts;
  }

  // An unsupported native event proves that the supported call inventory is incomplete. Keep
  // the raw capture, withhold the public log and unknown totals, and preserve proven overruns.
  unaccounted(): void {
    this.unaccountedCommands = true;
  }

  get commandCount(): number {
    return this.started;
  }
  /** The most files a live inventory has shown at once. */
  get liveFiles(): number {
    return Math.max(this.livePeak?.files ?? 0, this.overFiles);
  }
  // Set once the sandbox locations exist, before the provider request is written.
  protect(paths: readonly HostPath[]): void {
    // An exceptionally deep/aliased layout cannot fit the bounded protection map. Keep its log
    // private rather than dropping a prefix and accidentally publishing an unprotected ancestor.
    this.hostPaths = validHostPaths(paths) ? paths : [];
    this.encodedHostPath ||= !validHostPaths(paths);
  }

  start(id: string, text: string, cwd: string | null, _now = Date.now()): void {
    if (this.calls.has(id)) return; // repeated frame of the same call
    this.privateEcho ||= containsEncodedText(text, this.privateTexts);
    this.privateEcho ||= containsEncodedText(cwd ?? '', this.privateTexts);
    // The frozen contract requires a positive original byte length. Keep an empty call privately
    // and report an evidence gap instead of inventing command bytes or an uploadable log.
    this.unrepresentableCommands ||= text.length === 0;
    this.started++;
    if (this.retained.length >= this.commandCapacity) this.calls.set(id, null);
    else {
      const describe = (complete: string): PublicCommand => {
        const command = utf8Prefix(complete, commandTextBytes);
        return {
          command,
          commandTruncated: command.length < complete.length,
          commandBytes: Buffer.byteLength(complete),
          commandSha256: sha256(complete),
        };
      };
      // Only the complete text can describe its tokenized form's length and digest.
      this.encodedHostPath ||= hasEncodedHostPath(text, this.hostPaths);
      const shown = protectHostText(text, this.hostPaths);
      // A spelling that survives literal tokenization can cross the retained prefix boundary, where no
      // check on the prefix can see it. Decide on the complete text; the public log is then withheld.
      this.encodedHostPath ||= containsEncodedText(
        shown,
        this.hostPaths.map((entry) => entry.value)
      );
      const entry = {
        sequence: this.retained.length + 1,
        ...describe(text),
        ...(shown === text ? {} : { shown: describe(shown) }),
        cwd,
        exitCode: null,
        durationMs: null,
        output: '',
        truncated: false,
        completed: false,
      };
      this.retained.push(entry);
      this.calls.set(id, entry);
    }
    if (this.started > this.limits.maxCommands) this.budget ??= 'commands';
  }

  // Append observed output to a call (or to the command a Codex session continues), within the bounds.
  record(
    id: string,
    text: string,
    result: {
      exitCode?: number | null;
      durationMs?: number | null;
      finished: boolean;
      session?: string | null;
      truncated?: boolean;
    },
    _now = Date.now()
  ): void {
    const entry = this.calls.has(id)
      ? this.calls.get(id)
      : result.session != null
        ? this.sessions.get(result.session)
        : undefined;
    if (entry === undefined) throw new ProviderError('invalid_output');
    // The command log is bounded; the wall-time limit is not. A duration is checked even when its command
    // is past the log's capacity.
    if (result.finished && (result.durationMs ?? 0) > this.limits.commandWallMs) this.wallOverrun = true;
    if (entry === null || entry.completed) return;
    const privacyKey = String(entry.sequence);
    const observed = (this.outputTails.get(privacyKey) ?? '') + text;
    this.privateEcho ||= containsEncodedText(observed, this.privateTexts);
    const tailLength = Math.max(0, ...this.privateTexts.map((value) => value.length * 6));
    if (!this.privateEcho && tailLength) this.outputTails.set(privacyKey, observed.slice(-tailLength));
    const room = Math.min(
      this.limits.commandOutputBytes - Buffer.byteLength(entry.output),
      this.limits.totalOutputBytes - this.outputBytes
    );
    const kept = utf8Prefix(text, Math.max(0, room));
    if (kept.length < text.length || result.truncated) entry.truncated = true;
    entry.output += kept;
    this.outputBytes += Buffer.byteLength(kept);
    if (result.finished) {
      entry.completed = true;
      entry.exitCode = result.exitCode ?? null;
      // A write_stdin wall time measures only that poll. The process may have exited while the
      // model was thinking, so neither that value nor start-to-last-poll elapsed is its duration.
      entry.durationMs = this.yielded.has(entry) ? null : (result.durationMs ?? null);
      this.outputTails.delete(privacyKey);
    } else if (result.session != null) {
      this.yielded.add(entry);
    }
    this.check();
  }

  // Codex unified exec: a command still running is continued by write_stdin on its session.
  continueAs(session: string, id: string): void {
    const entry = this.calls.get(id);
    if (entry !== undefined) this.sessions.set(session, entry);
  }
  continuation(id: string, session: string, text = ''): void {
    if (this.calls.has(id)) return;
    const command = this.sessions.get(session) ?? null;
    if (text) {
      // Nonempty stdin is model-authored program/input, not just a poll. Retain and budget the
      // operation separately; its process output and exit status still belong to the running command.
      this.privateEcho ||= containsEncodedText(text, this.privateTexts);
      this.start(id, `write_stdin ${JSON.stringify({ session_id: session, chars: text })}`, command?.cwd ?? null);
    }
    // An ordinary model mistake produces a native error result, not a new command or protocol failure.
    this.calls.set(id, command);
  }

  scratch(bytes: number | null): void {
    this.scratchBytes = bytes;
    if (bytes !== null && bytes > this.limits.scratchBytes) {
      this.budget ??= 'scratch_bytes';
      this.overBytes = Math.max(this.overBytes, bytes);
    }
  }
  // A live inventory: either lower bound over its limit proves an overrun, even when incomplete.
  observe(observed: ScratchObservation): void {
    const observedAt = new Date().toISOString();
    const diagnostics = observed.diagnostics
      ? { observedAt, phase: 'live' as const, complete: observed.complete, ...observed.diagnostics }
      : null;
    if (
      this.reliability &&
      (!this.livePeak ||
        observed.files > this.livePeak.files ||
        (observed.files === this.livePeak.files && observed.complete))
    ) {
      this.livePeak = { source: 'client_monitor', observedAt, files: observed.files, complete: observed.complete };
      this.diagnostics.livePeak = diagnostics;
    }
    // The first observation that itself proves an overrun keeps the paths that contributed to it.
    if (
      this.reliability &&
      !this.diagnostics.liveOverrun &&
      (observed.files > this.limits.maxFiles || observed.bytes > this.limits.scratchBytes)
    )
      this.diagnostics.liveOverrun = diagnostics;
    this.scratch(observed.complete || observed.bytes > this.limits.scratchBytes ? observed.bytes : null);
    if (observed.files > this.limits.maxFiles) {
      this.budget ??= 'files';
      this.overFiles = Math.max(this.overFiles, observed.files);
    }
  }

  // A tool-call frame can precede actual execution by an arbitrary queue wait. Only a native
  // duration proves a wall-time overrun; frame clocks cannot measure command liveness or runtime.
  check(_now = Date.now()): ComputationBudget | null {
    if (this.retained.some((entry) => (entry.durationMs ?? 0) > this.limits.commandWallMs))
      this.budget ??= 'command_wall_time';
    return this.budget;
  }

  stop(_now = Date.now()): void {
    this.check();
  }

  /**
   * The crossings that stop a go-v2 subscription solve (#57 R2a): scratch size and one command's wall time.
   * `budget` names the first crossing of any kind, which may be an observed count.
   */
  get hardBudget(): Extract<ComputationBudget, 'scratch_bytes' | 'command_wall_time'> | null {
    if (this.overBytes > 0 || (this.scratchBytes !== null && this.scratchBytes > this.limits.scratchBytes))
      return 'scratch_bytes';
    return this.wallOverrun || this.retained.some((entry) => (entry.durationMs ?? 0) > this.limits.commandWallMs)
      ? 'command_wall_time'
      : null;
  }

  get wallTimeEnforcement(): 'observed' | 'unenforced' {
    return this.retained.some((entry) => entry.durationMs === null) ? 'unenforced' : 'observed';
  }

  finish(
    scratchBytes: number | null,
    producedFiles: number | null,
    lowerBounds = { scratchBytes: 0, producedFiles: 0 },
    capture?: FileAccounting['capture'],
    captured?: InventoryCounts
  ): void {
    // An incomplete inventory cannot establish a complete total, but an observed lower bound can
    // still prove an overrun. A live overrun stays the reported measure even if files vanished before
    // capture (for example during termination cleanup); never guess an under-limit total.
    const observedBytes = Math.max(lowerBounds.scratchBytes, this.scratchBytes ?? 0, this.overBytes);
    this.scratch(
      scratchBytes !== null
        ? Math.max(scratchBytes, this.overBytes)
        : observedBytes > this.limits.scratchBytes
          ? observedBytes
          : null
    );
    const observedFiles = Math.max(lowerBounds.producedFiles, this.overFiles);
    this.producedFiles =
      producedFiles !== null
        ? Math.max(producedFiles, this.overFiles)
        : observedFiles > this.limits.maxFiles
          ? observedFiles
          : null;
    if (this.reliability) {
      this.fileAccounting = {
        format: 'file-accounting-v1',
        livePeak: this.livePeak,
        capture: capture ?? {
          source: 'client_capture',
          capturedAt: new Date().toISOString(),
          complete: false,
          gaps: 1,
          totalFiles: null,
          enumeratedFiles: lowerBounds.producedFiles,
        },
      };
      // These are client sequence timestamps, not trusted service times. A wall-clock rollback
      // cannot put final capture before its live observation or make retained evidence undecodable.
      if (this.livePeak && this.fileAccounting.capture.capturedAt < this.livePeak.observedAt)
        this.fileAccounting.capture.capturedAt = this.livePeak.observedAt;
      // Bound to the (ordered) capture it describes; a failed capture has no inventory to describe.
      this.diagnostics.finalCapture =
        capture && captured
          ? {
              observedAt: this.fileAccounting.capture.capturedAt,
              phase: 'final_capture',
              complete: capture.complete,
              ...captured,
            }
          : null;
      this.producedFiles = observedFileLowerBound(this.fileAccounting);
    }
    if (this.producedFiles !== null && this.producedFiles > this.limits.maxFiles) this.budget ??= 'files';
  }

  counters() {
    const durations = this.retained.map((entry) => entry.durationMs).filter((value): value is number => value !== null);
    return {
      commands: !this.unaccountedCommands || this.started > this.limits.maxCommands ? this.started : null,
      failedCommands:
        this.unaccountedCommands ||
        this.retained.length < this.started ||
        this.retained.some((entry) => !entry.completed || entry.exitCode === null)
          ? null
          : this.retained.filter((entry) => entry.completed && entry.exitCode !== null && entry.exitCode !== 0).length,
      commandWallMs:
        !this.unaccountedCommands && durations.length === this.started
          ? durations.reduce((sum, value) => sum + value, 0)
          : null,
      maxCommandWallMs:
        (!this.unaccountedCommands && durations.length === this.started) ||
        (this.unaccountedCommands && Math.max(0, ...durations) > this.limits.commandWallMs)
          ? Math.max(0, ...durations)
          : null,
      outputBytes: this.unaccountedCommands ? null : this.outputBytes,
      truncatedOutputs:
        this.unaccountedCommands || this.retained.length < this.started
          ? null
          : this.retained.filter((entry) => entry.truncated).length,
      scratchBytes: this.scratchBytes,
      producedFiles: this.producedFiles,
      ...(this.fileAccounting ? { fileAccounting: this.fileAccounting } : {}),
      budget: this.budget,
    };
  }

  toRecord(
    files: readonly RetainedFile[],
    omittedFiles: ComputationRecord['omittedFiles'],
    captureIncomplete = false
  ): ComputationRecord {
    return {
      format: this.commandAllowance
        ? 'coldharvest-computation-record-v4'
        : this.fileBudget
          ? 'coldharvest-computation-record-v3'
          : this.reliability
            ? 'coldharvest-computation-record-v2'
            : 'coldharvest-computation-record-v1',
      ...(this.fileAccounting ? { fileAccounting: this.fileAccounting } : {}),
      ...(this.reliability && this.unaccountedCommands ? { unaccountedCommands: true } : {}),
      commands: this.retained.map(({ completed: _completed, ...entry }) => ({ ...entry })),
      omittedCommands: this.started - this.retained.length,
      files: [...files],
      omittedFiles: { ...omittedFiles },
      privateEcho: this.privateEcho,
      unrepresentableCommands: this.unrepresentableCommands,
      hostPaths: [...this.hostPaths],
      ...(captureIncomplete || this.unaccountedCommands ? { captureIncomplete: true } : {}),
      ...(this.encodedHostPath ? { encodedHostPath: true } : {}),
      ...(this.reliability ? { fileDiagnostics: { ...this.diagnostics } } : {}),
    };
  }
}

// Codex unified-exec output header ("Wall time: …", "Process exited with code N" or "Process running
// with session ID N", "Output:"), followed by the model-visible command output.
export function parseCodexExecOutput(
  text: string,
  continuation = false
): {
  exitCode: number | null;
  durationMs: number | null;
  session: string | null;
  output: string;
  finished: boolean;
  truncated: boolean;
} {
  const marker = text.indexOf('\nOutput:\n');
  const header = marker === -1 ? '' : text.slice(0, marker);
  const exit = /^Process exited with code (-?\d+)$/m.exec(header);
  const running = /^Process running with session ID (\d+)$/m.exec(header);
  const wall = /^Wall time: (\d+(?:\.\d+)?) seconds$/m.exec(header);
  return {
    exitCode: exit ? Number(exit[1]) : null,
    durationMs: wall && exit ? Math.round(Number(wall[1]) * 1000) : null,
    session: running ? running[1]! : null,
    // A refused or failed call has no header: its whole text is the observed result.
    output: marker === -1 ? text : text.slice(marker + '\nOutput:\n'.length),
    // A refused poll (for example stdin closed) says nothing about the original process.
    // Only a native exit report can finish a command through write_stdin.
    finished: !running && (!continuation || exit !== null),
    truncated:
      /^Warning: truncated output\b/m.test(text) || /(?:\u2026|\.\.\.)\d+ tokens truncated(?:\u2026|\.\.\.)/.test(text),
  };
}

// Claude Code Bash errors may carry an "Exit code N" prefix. is_error:false is not an exit
// status: the harness can treat grep's no-match exit 1 as a non-error, without exposing the code.
// An oversized result is persisted by Claude Code itself and arrives as a preview: retained as truncated.
// nativeEnvironment (process.ts) sets CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 before launch, removing
// run_in_background from the supported Bash surface; these are synchronous results, not start notices.
export function parseClaudeBashResult(
  content: unknown,
  isError: boolean
): { exitCode: number | null; output: string; truncated: boolean } {
  const output =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
            .join('')
        : '';
  const truncated =
    output.trimStart().startsWith('<persisted-output>') || /\.\.\. \[\d+ characters truncated\] \.\.\./.test(output);
  if (!isError) return { exitCode: null, output, truncated };
  const exit = /^Exit code (-?\d+)\n?/.exec(output);
  return { exitCode: exit ? Number(exit[1]) : null, output: exit ? output.slice(exit[0].length) : output, truncated };
}

// Claude Code has two writable trees. Prefix their evidence paths to keep the namespaces disjoint.
type ComputationRoot = { directory: string; prefix: string; kind?: 'research' | 'runtime' };
export type ComputationRoots = string | readonly ComputationRoot[];
const rootsOf = (roots: ComputationRoots): readonly ComputationRoot[] =>
  typeof roots === 'string' ? [{ directory: roots, prefix: '' }] : roots;

// Empty files and deep trees do not consume the disk-byte budget. Bound traversal independently,
// stream directory entries, and tell the caller when it cannot claim a complete inventory.
// `bounded` marks the traversal limits themselves; `missing` is an entry or directory that vanished.
type InventoryGap = 'missing' | 'unavailable' | 'bounded';
const byteChild = (parent: string | Buffer, name: Buffer): Buffer =>
  Buffer.concat([Buffer.from(parent), Buffer.from(path.sep), name]);

// Pin each directory before opening a child. A surviving command may rename its scratch files.
export async function scratchDirectory(root: string, parts: readonly Buffer[]) {
  if (!supportsDirectoryHandles) return { handle: null, location: parts.reduce<string | Buffer>(byteChild, root) };
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let handle = await fs.open(root, flags);
  try {
    for (const part of parts) {
      const next = await fs.open(byteChild(await directoryHandlePath(handle), part), flags);
      await handle.close();
      handle = next;
    }
    return { handle, location: await directoryHandlePath(handle) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function scratchFile(root: string, parts: readonly Buffer[]) {
  const parent = await scratchDirectory(root, parts.slice(0, -1));
  try {
    return await fs.open(
      byteChild(parent.location, parts.at(-1)!),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } finally {
    await parent.handle?.close();
  }
}

async function* scratchInventory(
  roots: ComputationRoots,
  signal: AbortSignal,
  visitLimit = legacyTraversalEntries
): AsyncGenerator<
  | { root: string; parts: Buffer[]; relative: string; portable: boolean; info: Stats; forkBytes: number | null }
  | { error: InventoryGap }
> {
  const pending: { root: string; parts: Buffer[]; relative: string; portable: boolean; depth: number }[] = rootsOf(
    roots
  ).map((root) => ({ root: root.directory, parts: [], relative: root.prefix, portable: true, depth: 0 }));
  let visited = 0;
  while (pending.length) {
    if (signal.aborted) {
      yield { error: 'unavailable' };
      return;
    }
    const { root, parts, relative, portable, depth } = pending.pop()!;
    if (depth >= 32 || Buffer.byteLength(relative) > 4096) {
      yield { error: 'bounded' };
      continue;
    }
    let opened: Awaited<ReturnType<typeof scratchDirectory>> | undefined;
    try {
      opened = await scratchDirectory(root, parts);
      const location = opened.location;
      const info = opened.handle ? await opened.handle.stat() : await fs.lstat(location);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('changed directory');
      // Node supports byte names here; the pinned opendir typings omit the 'buffer' encoding.
      for await (const entry of await fs.opendir(location, { encoding: 'buffer' as BufferEncoding })) {
        if (signal.aborted) {
          yield { error: 'unavailable' };
          return;
        }
        if (++visited > visitLimit) {
          yield { error: 'bounded' };
          return;
        }
        // Filesystem names are bytes on Linux. Lossy UTF-8 decoding must never make a real
        // entry look like a vanished temporary, nor let a hidden subtree escape disk accounting.
        const rawName: unknown = entry.name;
        if (!Buffer.isBuffer(rawName)) throw new Error('byte directory entries unavailable');
        const decoded = rawName.toString('utf8');
        const representable = portable && Buffer.from(decoded).equals(rawName);
        const name = relative ? `${relative}/${decoded}` : decoded;
        if (Buffer.byteLength(name) > 4096) {
          yield { error: 'bounded' };
          continue;
        }
        const file = byteChild(location, rawName);
        let stat: Stats;
        let forkBytes: number | null = 0;
        try {
          stat = await fs.lstat(file);
          if (process.platform === 'darwin' && stat.isFile()) {
            try {
              const pinned = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
              try {
                stat = await pinned.stat();
                forkBytes = await resourceForkBytes(pinned);
              } finally {
                await pinned.close();
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
              // Keep the known data-fork lower bound but do not publish a complete inventory.
              const code = (error as NodeJS.ErrnoException).code;
              forkBytes = code === 'EACCES' || code === 'EPERM' ? await unreadableFileForkBytes(file, stat) : null;
            }
          }
        } catch (error) {
          yield { error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable' };
          continue;
        }
        if (stat.isDirectory())
          pending.push({ root, parts: [...parts, rawName], relative: name, portable: representable, depth: depth + 1 });
        else yield { root, parts: [...parts, rawName], relative: name, portable: representable, info: stat, forkBytes };
      }
    } catch (error) {
      // A build directory removed between listing and traversal is a vanished temporary too.
      yield { error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable' };
    } finally {
      await opened?.handle?.close();
    }
  }
}

/** Space already occupied by a live grant. Holes, shared links and names that vanished
 * cannot be credited as recoverable disk space when admitting another solve. */
export async function allocatedScratchBytes(directories: readonly string[], device: string): Promise<number> {
  let bytes = 0;
  const seen = new Set<number>();
  const roots = directories.map((directory) => ({ directory, prefix: '' }));
  for await (const entry of scratchInventory(roots, AbortSignal.timeout(500), 8192)) {
    if ('error' in entry) continue;
    const { info } = entry;
    if (
      info.isFile() &&
      info.nlink === 1 &&
      Number.isSafeInteger(info.ino) &&
      String(info.dev) === device &&
      !seen.has(info.ino)
    ) {
      seen.add(info.ino);
      bytes += Math.min(info.size, info.blocks * 512);
    }
  }
  return bytes;
}

// Issue 28 B04: bounded aggregates of one inventory pass. Totals, roots and types cover every counted
// (non-directory) entry; directory groups and samples name only portable, safe root-relative paths, so
// an unrepresentable name still counts but is never published as a path. Directory groups are each
// entry's immediate parent, largest first. Samples take the newest entry of each of those groups in
// turn: the paths most likely to have pushed an inventory over its limit. These describe what one
// traversal saw; they are never an exemption, and an incomplete pass is only a lower bound.
export type InventoryCounts = Omit<FileDiagnostics, 'observedAt' | 'phase' | 'complete'>;
type DiagnosticRoot = FileDiagnostics['roots'][number]['root'];
type DiagnosticType = FileDiagnostics['types'][number]['type'];
const diagnosticGroups = 16;
const diagnosticSamples = 16;
type DiagnosticEntry = {
  root: DiagnosticRoot;
  path: string | null;
  type: DiagnosticType;
  bytes: number;
  mtimeMs: number;
};
export class InventoryDiagnostics {
  private readonly entries: DiagnosticEntry[] = [];
  private readonly roots: readonly ComputationRoot[];
  constructor(roots: ComputationRoots) {
    this.roots = rootsOf(roots);
  }
  add(entry: { root: string; relative: string; portable: boolean; info: Stats; forkBytes?: number | null }): void {
    const owner = this.roots.find((value) => value.directory === entry.root);
    const within = owner?.prefix ? entry.relative.slice(owner.prefix.length + 1) : entry.relative;
    this.entries.push({
      root: owner?.kind ?? 'research',
      path: entry.portable && safeRelativePathSchema.safeParse(within).success ? within : null,
      type: entry.info.isFile() ? 'regular' : entry.info.isSymbolicLink() ? 'symlink' : 'other',
      bytes: entry.info.isFile() ? entry.info.size + (entry.forkBytes ?? 0) : 0,
      mtimeMs: entry.info.mtimeMs,
    });
  }
  largestFile(): ScratchFile | undefined {
    let largest: DiagnosticEntry | undefined;
    for (const entry of this.entries)
      if (
        entry.type === 'regular' &&
        (!largest || entry.bytes > largest.bytes || (entry.bytes === largest.bytes && largest.path === null))
      )
        largest = entry;
    if (!largest?.path) return undefined;
    return { root: largest.root, path: largest.path, bytes: largest.bytes };
  }
  counts(): InventoryCounts {
    type Count = { files: number; bytes: number };
    const tally = <K>(map: Map<K, Count>, key: K, bytes: number) => {
      const value = map.get(key) ?? { files: 0, bytes: 0 };
      map.set(key, { files: value.files + 1, bytes: value.bytes + bytes });
    };
    const roots = new Map<DiagnosticRoot, Count>();
    const types = new Map<DiagnosticType, Count>();
    const groups = new Map<string, Count & { root: DiagnosticRoot; path: string | null; members: DiagnosticEntry[] }>();
    let bytes = 0;
    for (const entry of this.entries) {
      bytes += entry.bytes;
      tally(roots, entry.root, entry.bytes);
      tally(types, entry.type, entry.bytes);
      if (entry.path === null) continue;
      const parent = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : null;
      if (parent !== null && !safeRelativePathSchema.safeParse(parent).success) continue;
      const key = `${entry.root}\0${parent ?? ''}`;
      const group = groups.get(key) ?? { root: entry.root, path: parent, files: 0, bytes: 0, members: [] };
      group.files++;
      group.bytes += entry.bytes;
      group.members.push(entry);
      groups.set(key, group);
    }
    const ordered = [...groups.values()].sort(
      (a, b) =>
        b.files - a.files ||
        b.bytes - a.bytes ||
        (a.root === b.root ? 0 : a.root === 'research' ? -1 : 1) ||
        (a.path === null ? (b.path === null ? 0 : -1) : b.path === null ? 1 : compareEvidencePaths(a.path, b.path))
    );
    const newest = ordered.map((group) =>
      [...group.members].sort((a, b) => b.mtimeMs - a.mtimeMs || compareEvidencePaths(a.path!, b.path!))
    );
    const samples: InventoryCounts['samples'] = [];
    for (let round = 0; samples.length < diagnosticSamples && newest.some((members) => members.length > round); round++)
      for (const members of newest) {
        const entry = members[round];
        if (!entry) continue;
        samples.push({ root: entry.root, path: entry.path!, type: entry.type, bytes: entry.bytes });
        if (samples.length === diagnosticSamples) break;
      }
    return {
      files: this.entries.length,
      bytes,
      roots: (['research', 'runtime'] as const).flatMap((root) => {
        const value = roots.get(root);
        return value ? [{ root, ...value }] : [];
      }),
      types: (['regular', 'symlink', 'other'] as const).flatMap((type) => {
        const value = types.get(type);
        return value ? [{ type, ...value }] : [];
      }),
      directories: ordered
        .slice(0, diagnosticGroups)
        .map(({ root, path: directory, files, bytes: size }) => ({ root, path: directory, files, bytes: size })),
      samples,
    };
  }
}

// Live lower bounds over every writable tree, without following links. Like the final capture,
// `files` counts every non-directory entry. An over-limit lower bound proves an overrun at once;
// otherwise only a complete inventory is a total.
export interface ScratchObservation {
  readonly bytes: number;
  readonly files: number;
  readonly complete: boolean;
  // The traversal limits were reached, so later entries (including a growing file) are unseen.
  readonly bounded: boolean;
  // Issue 28 B04: aggregates of the same entries counted above (absent in hand-built observations).
  readonly diagnostics?: InventoryCounts;
}
export async function observeScratch(
  roots: ComputationRoots,
  limits: Pick<Limits, 'scratchBytes' | 'maxFiles'> & BudgetLimits,
  signal = AbortSignal.timeout(5000),
  // go-v2 subscription routes observe the file count (#57 R2): the inventory keeps measuring bytes past it,
  // so a readable tree with many files is still a complete observation.
  observeFiles = false
): Promise<ScratchObservation> {
  let bytes = 0,
    files = 0,
    complete = true,
    bounded = false;
  const diagnostics = new InventoryDiagnostics(roots);
  for await (const entry of scratchInventory(roots, signal, traversalEntries(limits))) {
    // A disappearing temporary contributes no live bytes. Keep observed lower bounds on errors.
    if ('error' in entry) {
      complete &&= entry.error === 'missing';
      bounded ||= entry.error === 'bounded';
    } else {
      // Every entry in the command-writable trees consumes the same limit. A helper-looking
      // pathname is not trusted provenance: excluding it would let commands bypass the budget.
      files++;
      complete &&= entry.forkBytes !== null;
      if (entry.info.isFile()) bytes += entry.info.size + (entry.forkBytes ?? 0);
      diagnostics.add(entry);
    }
    if (bytes > limits.scratchBytes || (!observeFiles && files > limits.maxFiles))
      return { bytes, files, complete: false, bounded, diagnostics: diagnostics.counts() };
  }
  return { bytes, files, complete, bounded, diagnostics: diagnostics.counts() };
}

// After process teardown, preserve accessible files even if a command left unreadable entries.
// Gaps are explicit and make inventory totals unavailable; they never masquerade as an empty tree.
export async function retainScratch(
  roots: ComputationRoots,
  destination: string,
  limits: Pick<Limits, 'maxFiles' | 'maxFileBytes'> & BudgetLimits,
  // Cleanup gets its own bounded allowance even when the provider was cancelled or timed out.
  // A go-v1.8 salvage of up to 4,096 files needs about 20 s on an idle host but several times that under fsync
  // contention; 600 s keeps a loaded host's capture complete. Earlier profiles keep 30 s.
  signal = AbortSignal.timeout(limits.salvageFiles === undefined ? 30000 : fileBudgetCleanupMs),
  explicitAccounting = false,
  onResearchOmission?: (reason: keyof ComputationRecord['omittedFiles'], relativePath: string) => void,
  prioritizeResearchFile?: (relativePath: string) => boolean
): Promise<{
  files: RetainedFile[];
  omittedFiles: ComputationRecord['omittedFiles'];
  largestFile: ScratchFile | undefined;
  scratchBytes: number | null;
  producedFiles: number | null;
  observedScratchBytes: number;
  observedProducedFiles: number;
  incomplete: boolean;
  capture: FileAccounting['capture'];
  diagnostics: InventoryCounts;
}> {
  const omittedFiles = { unsafePath: 0, fileLimit: 0, sizeLimit: 0 };
  const omit = (reason: keyof typeof omittedFiles, root: string, relativePath: string) => {
    omittedFiles[reason]++;
    if (!onResearchOmission) return;
    const owner = rootsOf(roots).find(({ directory }) => directory === root);
    if (owner && owner.kind !== 'runtime')
      onResearchOmission(reason, owner.prefix ? relativePath.slice(owner.prefix.length + 1) : relativePath);
  };
  const diagnostics = new InventoryDiagnostics(roots);
  const candidates: { path: string; root: string; parts: Buffer[]; size: number }[] = [];
  let scratchBytes = 0,
    producedFiles = 0,
    gaps = 0,
    incomplete = false;
  for await (const entry of scratchInventory(roots, signal, traversalEntries(limits))) {
    if ('error' in entry) {
      incomplete = true;
      gaps++;
      if (!explicitAccounting) omittedFiles.unsafePath++;
      continue;
    }
    producedFiles++;
    diagnostics.add(entry);
    if (entry.info.isFile()) {
      scratchBytes += entry.info.size + (entry.forkBytes ?? 0);
      if (entry.forkBytes === null) {
        incomplete = true;
        gaps++;
      }
      if (entry.forkBytes !== 0 || !entry.portable || !safeRelativePathSchema.safeParse(entry.relative).success)
        omit('unsafePath', entry.root, entry.relative);
      else candidates.push({ path: entry.relative, root: entry.root, parts: entry.parts, size: entry.info.size });
    } else omit('unsafePath', entry.root, entry.relative); // links, sockets and pipes are never followed
  }
  const rootPriority = (root: string) =>
    rootsOf(roots).find((value) => value.directory === root)?.kind === 'runtime' ? 1 : 0;
  const filePriority = (file: (typeof candidates)[number]) => {
    if (!prioritizeResearchFile) return 0;
    const owner = rootsOf(roots).find(({ directory }) => directory === file.root);
    const relative = owner?.prefix ? file.path.slice(owner.prefix.length + 1) : file.path;
    return owner?.kind !== 'runtime' && prioritizeResearchFile(relative) ? 0 : 1;
  };
  // Retention favors research, while the inventory above still charges every writable file.
  candidates.sort(
    (a, b) =>
      filePriority(a) - filePriority(b) ||
      (explicitAccounting ? rootPriority(a.root) - rootPriority(b.root) : 0) ||
      compareEvidencePaths(a.path, b.path)
  );
  const files: RetainedFile[] = [];
  const keys = new Set<string>();
  // go-v1.8 salvage (#46): retain up to salvageFiles within retainedBytes; earlier profiles retain maxFiles.
  // Salvage never extends execution: it only keeps evidence of what existed at the stop.
  const retainFiles = limits.salvageFiles ?? limits.maxFiles;
  const retainBytes = limits.retainedBytes ?? Number.POSITIVE_INFINITY;
  let retainedBytes = 0;
  // Directory entries become durable once each, before the record that names them (never per file).
  const unsynced = new Set<string>();
  for (const [index, candidate] of candidates.entries()) {
    if (signal.aborted) {
      incomplete = true;
      gaps++;
      omittedFiles.unsafePath += explicitAccounting ? candidates.length - index : 1;
      break;
    }
    const key = transportPathKey(candidate.path);
    if (keys.has(key)) {
      omit('unsafePath', candidate.root, candidate.path);
      continue;
    }
    keys.add(key);
    if (candidate.size > limits.maxFileBytes || retainedBytes + candidate.size > retainBytes)
      omit('sizeLimit', candidate.root, candidate.path);
    else if (files.length >= retainFiles) omit('fileLimit', candidate.root, candidate.path);
    else {
      try {
        const handle = await scratchFile(candidate.root, candidate.parts);
        let bytes: Buffer;
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || (await resourceForkBytes(handle))) throw new Error('changed file');
          // A bounded read also protects against a file changing between inventory and capture.
          const buffer = Buffer.alloc(limits.maxFileBytes + 1);
          let count = 0;
          while (count < buffer.length) {
            const read = await handle.read(buffer, count, buffer.length - count, count);
            if (!read.bytesRead) break;
            count += read.bytesRead;
          }
          bytes = buffer.subarray(0, count);
        } finally {
          await handle.close();
        }
        if (bytes.length > limits.maxFileBytes || retainedBytes + bytes.length > retainBytes) {
          omit('sizeLimit', candidate.root, candidate.path);
          continue;
        }
        const target = path.join(destination, ...candidate.path.split('/'));
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await publishImmutable(path.dirname(target), path.basename(target), bytes);
        // The receipt must not outlive either the file data or any newly created directory entry.
        const boundary = path.dirname(path.dirname(path.resolve(destination)));
        for (let directory = path.resolve(path.dirname(target)); ; directory = path.dirname(directory)) {
          unsynced.add(directory);
          if (directory === boundary || directory === path.dirname(directory)) break;
        }
        retainedBytes += bytes.length;
        files.push({
          path: candidate.path,
          sha256: sha256(bytes),
          byteLength: bytes.length,
          ...(explicitAccounting
            ? { root: rootsOf(roots).find((root) => root.directory === candidate.root)?.kind ?? ('research' as const) }
            : {}),
        });
      } catch {
        incomplete = true;
        gaps++;
        omit('unsafePath', candidate.root, candidate.path);
      }
    }
  }
  // Deepest first, so each directory's new entries are durable before its parent's. A failed sync is a gap that makes
  // the capture incomplete; it never discards the files already retained.
  for (const directory of [...unsynced].sort((a, b) => b.length - a.length))
    try {
      await syncDirectory(directory);
    } catch {
      incomplete = true;
      gaps++;
    }
  return {
    files,
    omittedFiles,
    largestFile: incomplete ? undefined : diagnostics.largestFile(),
    scratchBytes: incomplete ? null : scratchBytes,
    producedFiles: incomplete ? null : producedFiles,
    observedScratchBytes: scratchBytes,
    observedProducedFiles: producedFiles,
    incomplete,
    capture: {
      source: 'client_capture',
      capturedAt: new Date().toISOString(),
      complete: !incomplete,
      gaps,
      totalFiles: incomplete ? null : producedFiles,
      enumeratedFiles: producedFiles,
    },
    diagnostics: diagnostics.counts(),
  };
}
