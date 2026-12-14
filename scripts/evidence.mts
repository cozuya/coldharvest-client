// Source-only evidence capture. A bounded view is never a review or qualification verdict.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { displayPath } from '../src/text.ts';

export const DEFAULT_BYTES = 4096;
export const DEFAULT_LINES = 40;
const SELECT_LIMIT = 8 * 1024 * 1024;
const kinds = ['github', 'json', 'review', 'diff', 'tests'] as const;
export type EvidenceKind = (typeof kinds)[number];
export type SourceIdentity = { head: string; headTree: string; dirty: boolean };
export type EvidenceOptions = {
  directory: string;
  kind: EvidenceKind;
  fields?: string[];
  exitCode?: number;
  source: SourceIdentity;
};
export type EvidenceReceipt = {
  version: 1;
  capturedAt: string;
  input: string;
  raw: string;
  rawSha256: string;
  rawBytes: number;
  receipt: string;
  kind: EvidenceKind;
  source: SourceIdentity;
  commandExit: number | null;
  capture: 'complete' | 'incomplete';
  selection: 'complete' | 'unavailable' | 'missing-fields';
  problems: string[];
  view: string[];
  omitted: boolean;
};

// Use the named checkout even when invoked from a Git hook or another worktree.
export function sourceGit(cwd: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', ['--no-replace-objects', '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
// Exact observation requires this capability; ordinary evidence capture retains
// its older Git compatibility instead of silently gaining an observer prerequisite.
export function localSourceGit(cwd: string, ...args: string[]): string {
  return sourceGit(cwd, '--no-lazy-fetch', ...args);
}
export function hiddenIndexEntries(cwd: string): boolean {
  // -v lowers the tag for assume-unchanged; S/s denotes skip-worktree. Status alone
  // cannot certify these files, including sparse checkouts, even when it is empty.
  return sourceGit(cwd, 'ls-files', '-v', '-z', '--', ':/')
    .split('\0')
    .some((entry) => /^[a-zS] /.test(entry));
}
export function headIdentity(
  cwd: string,
  { localObjectsOnly = false }: { localObjectsOnly?: boolean } = {}
): SourceIdentity {
  const read = localObjectsOnly ? localSourceGit : sourceGit;
  const git = (...args: string[]) => read(cwd, ...args);
  const head = git('rev-parse', 'HEAD');
  return {
    head,
    headTree: git('rev-parse', `${head}^{tree}`),
    dirty:
      hiddenIndexEntries(cwd) ||
      git('--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none').length >
        0,
  };
}

const sensitiveName = String.raw`password|passwd|secret|token|authorization|cookie|credential|private[-_ ]?key|api[-_ ]?key`;
const sensitive = new RegExp(sensitiveName, 'i');
const numericCounters = new Set([
  'inputtokens',
  'outputtokens',
  'totaltokens',
  'maxtokens',
  'maxinputtokens',
  'maxoutputtokens',
  'reasoningtokens',
  'cachedinputtokens',
  'cachecreationinputtokens',
  'cachereadinputtokens',
  'tokencount',
  'tokenlimit',
  'tokenbudget',
]);
function counter(name: string): boolean {
  return numericCounters.has(name.replaceAll('_', '').toLowerCase());
}
function sensitiveField(field: string, value: unknown): boolean {
  const parts = field
    .slice(1)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  return parts.some(
    (part, index) =>
      sensitive.test(part) &&
      !(index === parts.length - 1 && counter(part) && typeof value === 'number' && Number.isFinite(value))
  );
}
function sensitiveAssignment(normalized: string): boolean {
  // Normalize only for recognition. Withhold the whole text when a sensitive assignment is
  // found: interpreting arbitrary nested JSON, colored logs or source literals as scalar tokens
  // can expose a suffix. The original bytes always remain in the private raw artifact.
  // Command traces use space-separated credential flags as well as assignments.
  for (const match of normalized.matchAll(/(?<![\w-])--?([\w-]+)/g)) if (sensitive.test(match[1]!)) return true;
  // Classify complete names once; overlapping wildcards around a keyword can be quadratic.
  const names = /(?<![\w.-])([\w.-]+(?:[ \t]+key)?)["']?(?:\s*\])?\s*[=:]\s*/gi;
  for (let match = names.exec(normalized); match; match = names.exec(normalized)) {
    if (!sensitive.test(match[1]!)) continue;
    if (counter(match[1]!)) {
      const number = /^(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=$|[\s,;}\]])/.exec(
        normalized.slice(names.lastIndex, names.lastIndex + 128)
      );
      const following = number ? normalized[names.lastIndex + number[1]!.length] : undefined;
      if (number && Number.isFinite(Number(number[1])) && (following === undefined || /[\s,;}\]]/.test(following)))
        continue;
    }
    return true;
  }
  return false;
}
// Conservative assistance, not a sanitizer for arbitrary private prose or encoded secrets.
export function redact(value: string): string {
  // Withhold controls and serialized escapes before inspecting text. Stripping a
  // terminal hyperlink can hide its credential-bearing payload from recognition,
  // while subsequently echoing the original text would expose that same payload.
  if (
    /[\u001b\u0090-\u009f]/u.test(value) ||
    /\\(?:u(?:[0-9a-f]{4}|\{[0-9a-f]{1,6}\})|x[0-9a-f]{2}|e(?=[\[\]PX^_()])|0?(?:33|233))/i.test(value)
  )
    return '[REDACTED: terminal controls or serialized escapes present; inspect the private raw artifact]';
  // Recognition only: escaped JSON slashes/quotes must not obscure names or URLs.
  const normalized = value.replaceAll('\\', '');
  if (sensitiveAssignment(normalized))
    return '[REDACTED: sensitive assignment present; inspect the private raw artifact]';
  // Userinfo may be a password pair or a token used as the username. Any userinfo
  // is withheld, including percent-encoded bytes, without guessing a secret boundary.
  if (/(?<![\w+.-])[a-z][a-z0-9+.-]*:\/\/[^\s/?#]*@/i.test(normalized))
    return '[REDACTED: URL userinfo present; inspect the private raw artifact]';
  // HTTP schemes are case-insensitive. Validate Basic's encoded user:password instead
  // of guessing a minimum length; short Bearer values need a clear value boundary so
  // ordinary prose such as "the bearer of bad news" stays useful.
  const bearer = /\bBearer[ \t]+(?:[A-Za-z0-9._~+/-]{8,}=*|[A-Za-z0-9._~+/-]+=*(?=\s*(?:$|[\r\n"'`,;)}\]])))/i;
  const basic = /\bBasic[ \t]+([A-Za-z0-9+/]+={0,2})/gi;
  let authentication = bearer.test(normalized);
  for (const match of normalized.matchAll(basic)) {
    const encoded = match[1]!;
    const decoded = Buffer.from(encoded, 'base64');
    authentication ||=
      decoded.includes(0x3a) && decoded.toString('base64').replace(/=+$/, '') === encoded.replace(/=+$/, '');
  }
  if (authentication) return '[REDACTED AUTH: inspect the private raw artifact]';
  const masked = normalized
    .replace(
      /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g,
      '[REDACTED PRIVATE KEY]'
    )
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED TOKEN]');
  return masked !== normalized ? '[REDACTED: credential pattern present; inspect the private raw artifact]' : value;
}
function quoted(value: string, redactContent = true): string {
  // Reuse the client renderer's complete unsafe/default-ignorable Unicode class.
  // It preserves characters as visible escapes, including supplementary tag points.
  const displayed = displayPath(redactContent ? redact(value) : value);
  return displayed.startsWith('"') ? displayed : JSON.stringify(displayed);
}
function utf8Prefix(value: string, bytes: number): string {
  let result = '';
  let size = 0;
  for (const char of value) {
    size += Buffer.byteLength(char);
    if (size > bytes) break;
    result += char;
  }
  return result;
}
function pointer(value: unknown, field: string): { found: boolean; value: unknown } {
  let current = value;
  for (const key of field
    .slice(1)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    // Arrays expose a JavaScript `length` property that is not a JSON Pointer member.
    if (
      Array.isArray(current) &&
      (!/^(0|[1-9][0-9]*)$/.test(key) || !Number.isSafeInteger(Number(key)) || Number(key) >= current.length)
    )
      return { found: false, value: undefined };
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key))
      return { found: false, value: undefined };
    current = (current as Record<string, unknown>)[key];
  }
  return { found: true, value: current };
}
function select(receipt: EvidenceReceipt, content: Buffer, fields: string[]) {
  if (receipt.rawBytes > SELECT_LIMIT) {
    receipt.selection = 'unavailable';
    receipt.problems.push('selection-size-limit; inspect the complete raw artifact');
    receipt.omitted = true;
    return;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    receipt.selection = 'unavailable';
    receipt.problems.push('invalid-utf8');
    return;
  }
  if (receipt.kind === 'github' || receipt.kind === 'json') {
    const unavailableNumber = Symbol('numeric rendering would change source');
    let value: unknown;
    try {
      // Node 24 supplies each primitive's original JSON literal. Refuse a selected
      // number when rendering would round, overflow or otherwise rewrite that literal.
      value = JSON.parse(text, (_key: string, parsed: unknown, context?: { source?: string }) =>
        typeof parsed === 'number' && JSON.stringify(parsed) !== context?.source ? unavailableNumber : parsed
      );
    } catch {
      receipt.selection = 'unavailable';
      receipt.problems.push('malformed-json');
      return;
    }
    for (const field of fields) {
      const selected = pointer(value, field);
      if (!selected.found) {
        receipt.selection = 'missing-fields';
        receipt.view.push(`${quoted(field)}: [MISSING]`);
      } else if (selected.value === unavailableNumber) {
        receipt.selection = 'unavailable';
        receipt.omitted = true;
        if (!receipt.problems.includes('numeric-rendering-would-change'))
          receipt.problems.push('numeric-rendering-would-change');
        receipt.view.push(`${quoted(field)}: [UNAVAILABLE NUMBER: inspect the exact raw JSON literal]`);
      } else if (sensitiveField(field, selected.value)) {
        receipt.view.push(`${quoted(field)}: [REDACTED]`);
        receipt.omitted = true;
      } else if (selected.value !== null && typeof selected.value === 'object') {
        receipt.view.push(
          `${quoted(field)}: [${Array.isArray(selected.value) ? 'array' : 'object'}; select child fields]`
        );
        receipt.omitted = true;
      } else {
        receipt.omitted ||= typeof selected.value === 'string' && redact(selected.value) !== selected.value;
        const rendered = typeof selected.value === 'string' ? quoted(selected.value) : JSON.stringify(selected.value);
        const clipped = utf8Prefix(rendered, 512);
        receipt.view.push(`${quoted(field)}: ${clipped}${clipped !== rendered ? ' [TRUNCATED FIELD]' : ''}`);
        receipt.omitted ||= clipped !== rendered;
      }
    }
  } else {
    // Redact before splitting so multi-line private-key blocks cannot cross a display boundary.
    const redacted = redact(text);
    receipt.omitted ||= redacted !== text;
    const lines = redacted.split(/\r?\n/);
    receipt.view = lines.slice(0, DEFAULT_LINES).map((line) => {
      const rendered = quoted(line);
      const clipped = utf8Prefix(rendered, 512);
      receipt.omitted ||= clipped !== rendered;
      return clipped + (clipped !== rendered ? ' [TRUNCATED LINE]' : '');
    });
    receipt.omitted ||= lines.length > DEFAULT_LINES;
  }
}

export async function captureEvidence(input: string, options: EvidenceOptions): Promise<EvidenceReceipt> {
  if (!path.isAbsolute(input) || !path.isAbsolute(options.directory))
    throw new Error('Evidence paths must be absolute.');
  const stat = fs.lstatSync(options.directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error('Evidence directory must be an owned private directory (0700).');
  if (
    !kinds.includes(options.kind) ||
    !/^[a-f0-9]{40}$/.test(options.source.head) ||
    !/^[a-f0-9]{40}$/.test(options.source.headTree) ||
    typeof options.source.dirty !== 'boolean'
  )
    throw new Error('Invalid evidence kind or recorded source identity.');
  if (
    options.exitCode !== undefined &&
    (!Number.isInteger(options.exitCode) || options.exitCode < 0 || options.exitCode > 255)
  )
    throw new Error('Invalid command exit code.');
  const fields = options.fields ?? (options.kind === 'github' ? ['/number', '/title', '/state', '/html_url'] : []);
  if (fields.length > 32 || fields.some((field) => !/^\/(?:[^~]|~[01])*$/.test(field) || field.length > 256))
    throw new Error('Select at most 32 valid JSON pointers (256 characters each).');
  if (['github', 'json'].includes(options.kind) && fields.length === 0)
    throw new Error('JSON evidence requires explicit selected fields.');
  if (!['github', 'json'].includes(options.kind) && fields.length > 0)
    throw new Error('Selected fields apply only to JSON evidence.');
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(options.directory), 'evidence-'));
  const receipt: EvidenceReceipt = {
    version: 1,
    capturedAt: new Date().toISOString(),
    input,
    raw: path.join(directory, 'raw'),
    rawSha256: '',
    rawBytes: 0,
    receipt: path.join(directory, 'receipt.json'),
    kind: options.kind,
    source: { ...options.source },
    commandExit: options.exitCode ?? null,
    capture: 'incomplete',
    selection: 'unavailable',
    problems: [],
    view: [],
    omitted: false,
  };
  const chunks: Buffer[] = [];
  const output = fs.openSync(receipt.raw, 'wx', 0o600);
  try {
    const before = fs.statSync(input);
    if (!before.isFile()) throw new Error('not-regular-file');
    for await (const chunk of fs.createReadStream(input)) {
      const bytes = chunk as Buffer;
      fs.writeFileSync(output, bytes);
      receipt.rawBytes += bytes.length;
      if (receipt.rawBytes <= SELECT_LIMIT) chunks.push(bytes);
    }
    const after = fs.statSync(input);
    if (
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      receipt.rawBytes !== after.size
    )
      throw new Error('source-changed-during-capture');
    receipt.capture = 'complete';
  } catch (error) {
    // Exception text can contain the input's secrets; only stable named diagnostics are displayed.
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    receipt.problems.push(code === 'ENOENT' ? 'input-missing' : 'input-read-failed-or-changed');
  } finally {
    fs.closeSync(output);
  }
  // Hash what actually reached disk, including partial writes on capture failure.
  const hash = createHash('sha256');
  let retainedBytes = 0;
  for await (const chunk of fs.createReadStream(receipt.raw)) {
    hash.update(chunk);
    retainedBytes += chunk.length;
  }
  receipt.rawBytes = retainedBytes;
  receipt.rawSha256 = hash.digest('hex');
  if (receipt.commandExit === null) receipt.problems.push('command-exit-unknown');
  else if (receipt.commandExit !== 0) receipt.problems.push('command-failed');
  if (receipt.capture === 'complete') {
    receipt.selection = 'complete';
    select(receipt, Buffer.concat(chunks), fields);
  }
  fs.writeFileSync(receipt.receipt, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return receipt;
}

export function evidenceView(
  receipt: EvidenceReceipt,
  budget = { bytes: DEFAULT_BYTES, lines: DEFAULT_LINES }
): string {
  if (
    !Number.isInteger(budget.bytes) ||
    budget.bytes < 2048 ||
    budget.bytes > 16384 ||
    !Number.isInteger(budget.lines) ||
    budget.lines < 16 ||
    budget.lines > 120
  )
    throw new Error('Evidence budget must be 2048–16384 bytes and 16–120 lines.');
  const header = [
    `Evidence only: capture=${receipt.capture}; selection=${receipt.selection}; commandExit=${receipt.commandExit ?? 'unknown'}`,
    `HEAD=${receipt.source.head}; HEAD-tree=${receipt.source.headTree}; working-tree-dirty=${receipt.source.dirty}`,
    'Recorded HEAD is not a qualification binding or an identity for uncommitted content.',
    `problems=${quoted(receipt.problems.join(', ') || 'none')}`,
  ];
  const footer = [
    `raw=${quoted(receipt.raw, false)}`,
    `sha256=${receipt.rawSha256}; bytes=${receipt.rawBytes}`,
    `receipt=${quoted(receipt.receipt, false)}`,
  ];
  const marker = '[TRUNCATED VIEW: complete raw evidence is retained; inspect it before acceptance]';
  const size = (lines: string[]) => Buffer.byteLength(lines.join('\n') + '\n');
  if (size([...header, marker, ...footer]) > budget.bytes || header.length + footer.length + 1 > budget.lines)
    throw new Error('Evidence provenance exceeds the output budget; receipt retained on disk.');
  const selected: string[] = [];
  for (const line of receipt.view) {
    if (
      size([...header, ...selected, line, marker, ...footer]) > budget.bytes ||
      header.length + selected.length + footer.length + 2 > budget.lines
    )
      break;
    selected.push(line);
  }
  const truncated = receipt.omitted || selected.length !== receipt.view.length;
  return [...header, ...selected, ...(truncated ? [marker] : []), ...footer].join('\n') + '\n';
}

export async function evidenceMain(args: string[]): Promise<number> {
  const values = new Map<string, string>();
  const fields: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    const value = args[i + 1];
    if (
      !['--input', '--run-dir', '--kind', '--exit-code', '--field'].includes(key) ||
      value === undefined ||
      (key !== '--field' && values.has(key))
    )
      throw new Error(
        'Usage: node scripts/evidence.mts --input <absolute-file> --run-dir <private-directory> --kind <github|json|review|diff|tests> [--exit-code N] [--field /json/pointer]'
      );
    if (key === '--field') fields.push(value);
    else values.set(key, value);
  }
  const code = values.get('--exit-code');
  if (code !== undefined && !/^\d{1,3}$/.test(code)) throw new Error('Invalid command exit code.');
  const receipt = await captureEvidence(values.get('--input') ?? '', {
    directory: values.get('--run-dir') ?? '',
    kind: values.get('--kind') as EvidenceKind,
    source: headIdentity(process.cwd()),
    ...(code === undefined ? {} : { exitCode: Number(code) }),
    ...(fields.length ? { fields } : {}),
  });
  process.stdout.write(evidenceView(receipt));
  return receipt.capture !== 'complete' || receipt.selection !== 'complete' || receipt.problems.length > 0 ? 1 : 0;
}
function mainEntry(): boolean {
  try {
    return !!process.argv[1] && fs.realpathSync.native(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
if (mainEntry()) {
  try {
    process.exitCode = await evidenceMain(process.argv.slice(2));
  } catch {
    // Filesystem/Git errors can include unbounded paths or private stderr.
    console.error(
      'Evidence capture failed. Check arguments, the private output directory and Git checkout. Retained artifacts are not acceptance evidence.'
    );
    process.exitCode = 1;
  }
}
