import { createHash } from 'node:crypto';
import { idSchema } from '@coldharvest/contracts/go-v1';
import { captureNamePattern } from '../../providers/storage.ts';
import { basename, isAbsolute } from 'node:path';
import { refusedOutputFile } from '../repair.ts';
import { routeCheckFile } from '../route-check.ts';
import { acceptedSubmissionFile, provisionalSubmissionFile, submissionLogFile } from '../submit.ts';
import { computationLogPath } from '../solve.ts';

/** Supplied by the trusted input adapter, independent of the model and package. */
export interface PublicationExclusions {
  privateFileSha256: readonly string[];
  privateTexts: readonly string[];
}

const confidentialName =
  /^(?:\.ch|(?:prepared|dispatch|outcome|harness)\.json|\.coldharvest(?:-release-[a-z0-9._-]+)?(?:\.locks)?|\.env(?:\..*)?|\.(?:ssh|gnupg|aws|azure|docker|kube|codex|claude|npmrc|netrc|pypirc|git-credentials)|\.claude\.json|credentials(?:\.json)?|(?:launch-)?accounts\.json|launch-journals|outcome\.pending|auth\.json|hosts\.yml|id_(?:rsa|ed25519|ecdsa)|usage-(?:ledger|report)\.json|private[-_]inputs?|full[-_]texts?(?:\.[a-z0-9]+)?|provider[-_]captures?)$/i;

// Credential assignments: whole identifiers (OPENAI_API_KEY, AWS_SECRET_ACCESS_KEY, GH_TOKEN, accessToken,
// npm's _authToken), never a bare token or secret in prose. A quoted value of any length is a literal unless
// it is a documented placeholder or a shell expansion. In source code a bare value is a literal when it looks
// like a token (contains a digit or base64 punctuation); identifiers, attribute paths, type annotations,
// lookups and calls are references. In configuration files every bare scalar is a value.
const credentialName = String.raw`_?(?:(?:[A-Za-z0-9]{1,32}[_-]){0,16}(?:api[_-]?key|access[_-]?key|secret[_-]?(?:access[_-]?)?key|client[_-]?secret|private[_-]?key|(?:access|refresh|id|auth|session|bearer|api|oauth)[_-]?token|password|passwd)|(?:[A-Za-z0-9]{1,32}[_-]){1,16}(?:token|secret))`;
const placeholder = String.raw`(?:YOUR_[A-Z0-9_]{1,32}|\[REDACTED\]|\.{3,4}|…|\*{1,64}|<[^"'<>\n]{1,64}>|x{1,64}|X{1,64})`;
const placeholderValue = new RegExp('^' + placeholder + '$', 'i');

export function isPublicationCredentialPlaceholder(value: string): boolean {
  return placeholderValue.test(value);
}

const expansion = String.raw`\$[{(A-Za-z_]`;
const bareReference = String.raw`YOUR_(?:API_)?KEY(?![A-Za-z0-9_+/=-]|\.[A-Za-z0-9_])|os\.(?:environ(?:\[|\.get\()|getenv\()|process\.env(?:\.|\[)|[A-Za-z_][\w.]{0,64}\(|(?:[A-Za-z_]\w{0,63}\.){1,8}[A-Za-z_]\w{0,63}(?![A-Za-z0-9_.+/=-])`;
// A quote followed by ), ], comma or semicolon closes a string (getpass("Password: ")); it does not open a value.
const quoted = String.raw`"(?!${placeholder}")(?!${expansion})[^"\n),;\]]|'(?!${placeholder}')(?!${expansion})[^'\n),;\]]`;
const bareToken = String.raw`(?!${bareReference})(?=[A-Za-z_.-]{0,64}[0-9+/=])[A-Za-z0-9_+./=-]{8}`;
const literal = String.raw`(?:${quoted}|${bareToken})`;
// After a colon, a numeric type name (Uint8Array, UInt64, Float32Array) is a declaration, not a value. Other
// capitalized values with digits are literals: YAML and declarations look alike once lines are folded.
const typedLiteral = String.raw`(?:${quoted}|(?!(?-i:(?:Big)?(?:U|Ui)?[Ii]nt\d{1,3}(?:Clamped)?(?:Array)?|Float\d{1,3}(?:Array)?)(?![A-Za-z0-9_+./=-]))${bareToken})`;
// A recorded command-line argument is always a literal unless it is a placeholder or an expansion.
const argument = String.raw`(?:${quoted}|(?!-|${expansion}|${placeholder}(?![^\s"']))[^\s"']{1,8})`;
// A configuration scalar is a value unless it is empty, a YAML keyword, block
// indicator, anchor, alias or tag.
const scalar = String.raw`(?:${quoted}|(?![\w.-]{1,64}:(?: |$))(?!${placeholder}(?![A-Za-z0-9_+./=-])|${expansion}|(?:null|true|false|none|nil|yes|no|on|off|~)(?![A-Za-z0-9_+./=-])|[|>&*!])[A-Za-z0-9_+./=-])`;
const configCredential = new RegExp(
  String.raw`(?<![\w-])${credentialName}["']? *(?:[:=] *${scalar}|: *\n +${scalar})`,
  'gi'
);

export function isPublicationSignatureParameter(name: string): boolean {
  return /^(?:xamzsignature|xgoogsignature|sig|signature)$/i.test(name.replace(/[_-]/g, ''));
}

const signedParameter = new RegExp(
  String.raw`(?=((?:[?&#]|%(?:25){0,7}(?:3f|26|23))([a-z0-9_%.-]{1,96}?)(?:=|%(?:25){0,7}3d)(?!(?:${placeholder}(?=[.,;!?]*(?:$|[^A-Za-z0-9%._~+/=-]))|%(?:25){0,7}(?:26|23)))(?=[A-Za-z0-9%._~+/=-])))`,
  'gi'
);

const referenceToken = /[^\s"'<>\x1b`]+/g;
const webReferenceStart =
  /(?:\bhttps?(?::\/\/|%(?:25){0,7}3a%(?:25){0,7}2f%(?:25){0,7}2f)|^\?|(?:^|[=([{,:])(?:\/|\.\.?\/|[a-z0-9_.~%-]+\/|[a-z0-9_~-]+\.[a-z0-9_.~%-]+))/i;

/**
 * A link publication cannot carry, with what was wrong with it. `where` is filled in by the caller that knows which
 * field held it, so the terminal can say so instead of failing unexpectedly (CH-55532).
 */
export class PublicationReferenceRefusal extends Error {
  where: string | undefined;
  readonly reference: string;
  readonly reason: 'private' | 'address';
  constructor(
    reference: string,
    reason: 'private' | 'address',
    message = 'Publication refused because a valid, shareable URL without credentials or private text is required.'
  ) {
    super(message);
    this.reference = reference;
    this.reason = reason;
  }
  /**
   * The lines that explain it: the field and the reason, never the link. A signature, credential or private text can
   * sit in any part of it, encoded or not, and the scan that refused it may have stopped before checking the rest.
   */
  lines(): string[] {
    const where = this.where ? ' in ' + this.where : '';
    const stopped = 'Publication stopped before anything was created. ';
    if (this.reason === 'private')
      return [
        stopped +
          'A link' +
          where +
          ' contains private text from this attempt’s inputs or your credentials, so it is not shown.',
      ];
    return [
      stopped +
        'A link' +
        where +
        ' cannot be published: it is not a valid shareable web address, or it carries a credential or signature. It is not shown.',
    ];
  }
}

function checkSignedParameters(
  text: string,
  start: number,
  limit: number,
  cut: number,
  leadingReference: boolean
): boolean {
  let referenceAtCut = cut === 0 && leadingReference;
  for (const { 0: token, index } of text.matchAll(referenceToken)) {
    const continuesReference = index === 0 && leadingReference;
    const crossesCut = index < cut && index + token.length > cut;
    if (!crossesCut && !token.includes('=') && !token.includes('%')) continue;
    const locator = token.search(webReferenceStart);
    if (crossesCut) referenceAtCut = continuesReference || (locator >= 0 && index + locator < cut);
    if (!continuesReference && locator < 0) continue;
    signedParameter.lastIndex = Math.max(0, start - index);
    for (const match of token.matchAll(signedParameter)) {
      if (index + match.index + match[1]!.length > limit) break;
      if (!continuesReference && match.index < locator) continue;
      let key = match[2]!;
      for (let depth = 0; depth <= 8; depth++) {
        if (isPublicationSignatureParameter(key))
          throw new PublicationReferenceRefusal(
            token,
            'address',
            'Publication refused because a shareable URL without credentials or private text is required.'
          );
        if (!key.includes('%')) break;
        const decoded = new URLSearchParams('parameter=' + key).get('parameter')!;
        if (decoded === key) break;
        key = decoded;
      }
    }
  }
  return referenceAtCut;
}

// Every signature matches at most about 1000 characters, well inside the retained overlap.
const headerName = String.raw`(?:proxy-)?authorization|(?:set-)?cookie|x-api-key|api-key|x-auth-token`;
const headerPattern = new RegExp(String.raw`^(?:${headerName})$`, 'i');
// A captured header value: an opening quote followed by a credential, not a placeholder or a scheme
// that code completes from a variable ("Bearer " + token).
const headerValue = String.raw`" ?(?:(?:Basic|Bearer|token) +|(?!(?:Basic|Bearer|token) ))(?!${placeholder}")(?!${expansion})[^"\s]`;
// In a [name, value] pair (rawHeaders, header tuples) the value must look like a credential, so a list of
// header names such as ["Authorization", "Content-Type"] stays metadata.
const pairValue = String.raw`(?:(?:Basic|Bearer|token) +(?!${placeholder}["'])(?!${expansion})[^"'\s]|[^"'\s=]{1,128}=[^"'\s]|(?![A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+(?:["']|$))(?=[^"'\s]{0,64}\d)[^"'\s]{8})`;

function credentialValue(value: string) {
  // Separate the scheme first, then judge the remaining credential as a whole.
  const credential = value.trim().replace(/^(?:Basic|Bearer|token)\s+/i, '');
  return !!credential && !new RegExp(String.raw`^(?:${placeholder}$|${expansion})`, 'i').test(credential);
}

/** Structural checks on parsed JSON (HAR, header maps, Docker configs), whatever the member order. */
export function scanJsonObject(record: Record<string, unknown>): void {
  // A guest claim body carries an ordinary session receipt for a different
  // participant. It must never be treated as shareable research material.
  if (typeof record.guestReceipt === 'string' && /^[A-Za-z0-9_-]{43}$/.test(record.guestReceipt))
    refusePrivateMaterial();
  const { name, value, repo, visibilityAtCreation, commit, verifyCheckId, noveltyCheckId, email } = record;
  if (
    visibilityAtCreation === 'private' &&
    typeof repo === 'string' &&
    /^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(repo) &&
    ((typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit)) ||
      (typeof verifyCheckId === 'string' && typeof noveltyCheckId === 'string' && typeof email === 'object'))
  )
    refusePrivateMaterial();
  // Account stores include the private first-login attempt before any account has been saved.
  const { version, active, accounts, loginAttempt } = record;
  if (
    version === 1 &&
    (active === null || typeof active === 'string') &&
    Array.isArray(accounts) &&
    (loginAttempt === null ||
      (loginAttempt &&
        typeof loginAttempt === 'object' &&
        'idempotencyKey' in loginAttempt &&
        'client' in loginAttempt))
  )
    refusePrivateMaterial();

  // A prepared provider execution retains both its unredacted input and a private execution directory.
  const { request, directory, input, inputSha256, adapterVersion, controls } = record;
  if (
    request &&
    typeof request === 'object' &&
    'executionId' in request &&
    typeof request.executionId === 'string' &&
    typeof directory === 'string' &&
    isAbsolute(directory) &&
    typeof input === 'string' &&
    typeof inputSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(inputSha256) &&
    typeof adapterVersion === 'string' &&
    controls &&
    typeof controls === 'object' &&
    !Array.isArray(controls)
  )
    refusePrivateMaterial();

  // The workspace manifest binds private account and run IDs to its local absolute path.
  const { accountId, invocationId, workflowId, runId, path: workspacePath } = record;
  if (
    version === 1 &&
    Object.keys(record).length === 6 &&
    typeof workspacePath === 'string' &&
    isAbsolute(workspacePath) &&
    [accountId, invocationId, workflowId, runId].every((id) => idSchema.safeParse(id).success)
  )
    refusePrivateMaterial();

  // Subscription sandbox binding and Claude runtime retention store private host paths.
  const { executionId, scratch, runtime, retainedRuntime, copy, complete } = record;
  if (
    (typeof executionId === 'string' &&
      typeof scratch === 'string' &&
      isAbsolute(scratch) &&
      (runtime === null || (typeof runtime === 'string' && isAbsolute(runtime)))) ||
    (typeof retainedRuntime === 'string' &&
      isAbsolute(retainedRuntime) &&
      typeof copy === 'string' &&
      (copy === 'runtime' || copy === 'runtime.partial' || isAbsolute(copy)) &&
      typeof complete === 'boolean')
  )
    refusePrivateMaterial();
  // A captured {name, value} header record.
  if (
    typeof name === 'string' &&
    typeof value === 'string' &&
    headerPattern.test(name.trim()) &&
    credentialValue(value)
  )
    refusePrivateMaterial();
  for (const [key, member] of Object.entries(record)) {
    // A header map, with scalar or array values (Node's headersDistinct).
    if (headerPattern.test(key)) {
      for (const item of Array.isArray(member) ? member : [member])
        if (typeof item === 'string' && credentialValue(item)) refusePrivateMaterial();
    }
    // Docker registry logins, in any registry entry; an entry managed by a credential helper is empty.
    if (key === 'auths' && member && typeof member === 'object' && !Array.isArray(member)) {
      for (const entry of Object.values(member))
        if (entry && typeof entry === 'object')
          for (const field of ['auth', 'identitytoken', 'registrytoken', 'password'])
            if (
              typeof (entry as Record<string, unknown>)[field] === 'string' &&
              (entry as Record<string, string>)[field]
            )
              refusePrivateMaterial();
    }
  }
}

/** A flat array of strings holding [name, value] header pairs (Node's rawHeaders). */
const parsedPairValue = new RegExp('^' + pairValue, 'i');

export function scanJsonStrings(items: readonly string[]): void {
  for (let index = 0; index + 1 < items.length; index++) {
    const value = items[index + 1]!;
    if (headerPattern.test(items[index]!.trim()) && credentialValue(value) && parsedPairValue.test(value))
      refusePrivateMaterial();
  }
}

// Assignments (including typed ones, api_key: str = "..."), bracketed keys (env["API_KEY"] = ...) and
// command-line flags (--api-key VALUE).
const sourceCredential = new RegExp(
  String.raw`(?<![\w-])${credentialName}["']?\]? *(?:: *[A-Za-z_][\w.|\[\] ]{0,64}?= *${literal}|: *${typedLiteral}|= *${literal})|(?<![\w-])--?${credentialName}(?:=| +)${argument}|"--?${credentialName}" *, *"(?!${placeholder}")(?!${expansion})[^"\s]`,
  'gi'
);

const signatures = [
  /coldharvestDevelopmentCheckout|coldharvest-(?:usage-(?:ledger|report)|round-trips|budget-status|results-folder|computation-record)-v\d/i,
  /-----BEGIN (?:[A-Z0-9 ]{1,35} )?PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d/,
  /\b(?:gh[pousr]_|github_pat_|sk-|glpat-|xox[abposr]-)[A-Za-z0-9_-]{16}|\bnpm_[A-Za-z0-9]{36}|\bAIza[A-Za-z0-9_-]{35}|\b(?:AKIA|ASIA)[A-Z0-9]{16}/,
  /\beyJ[A-Za-z0-9_-]{8,512}\.eyJ[A-Za-z0-9_-]{8}/,
  /"(?:outcomeSha256|capturesSha256)" *: *"[a-f0-9]{64}/i,
  // Canonical publication recovery records can also be quoted within prose or logs.
  /"visibilityAtCreation" *: *"private" *, *"verifyCheckId" *: *"[^"]{1,128}" *, *"noveltyCheckId" *: *"[^"]{1,128}" *, *"email" *: *(?:\{|null\b)/,
  /"repo" *: *"https:\/\/github\.com\/[^"/]{1,128}\/[^"/]{1,100}" *, *(?:"createdAt" *: *"[^"]{1,64}" *, *)?"commit" *: *"[a-f0-9]{40}" *, *"visibilityAtCreation" *: *"private"/,
  // Private execution records: dispatch.json and harness.json in canonical key order.
  /"inputSha256" *: *"[a-f0-9]{64}" *, *"startedAt" *:|"initializedVersion" *: *(?:null|"[^"]{0,256}") *, *"path" *:/,
  // Claude stream events, by keys only those events carry, in any order. A bare session_id is not one:
  // computation logs record write_stdin process handles.
  /"(?:parent_tool_use_id|apiKeySource|claude_code_version|total_cost_usd|duration_api_ms|permission_denials)" *:|"type" *: *"(?:system|result)" *, *"subtype" *: *"(?:init|success|error_[a-z_]+)"/,
  // Captured header and cookie values (HAR, JSON, header maps and [name, value] pairs), decided on the
  // opening of a value. A header named in a schema or parameter declaration without a value is metadata.
  new RegExp(
    String.raw`"name" *: *"(?:${headerName})" *, *"value" *: *${headerValue}|"value" *: *${headerValue}[^"]{0,1024}" *, *"name" *: *"(?:${headerName})"|"(?:authorization|cookie|set-cookie)" *: *(?:\[ *)?${headerValue}|"cookies" *: *\[ *\{|["'](?:${headerName})["'] *, *["'] ?${pairValue}`,
    'i'
  ),
  // Docker registry logins: an auths entry holding an encoded credential (a credential helper is not one).
  /"auths" *: *\{ *"[^"]{1,256}" *: *\{[^{}]{0,512}"(?:auth|identitytoken|password)" *: *"[^"\s]/i,
  /(?<![\w-])(?:set-)?cookie["']? *: *["']?[^\s"';=,]{1,128}=[^\s;"']/i,
  // Netscape cookie jars (curl, wget): the file header, or a record with its tabs folded to spaces.
  /# (?:Netscape )?HTTP Cookie File|(?<!\S)(?:#HttpOnly_)?[A-Za-z0-9.-]{1,253} (?:TRUE|FALSE) \/\S{0,256} (?:TRUE|FALSE) \d{1,12} \S/,
  /"(?:receipt|guestReceipt)" *: *"[A-Za-z0-9_-]{43}/i,
  new RegExp(
    String.raw`\bauthorization["']? *[:=] *["']?(?:Basic|Bearer|token) +(?!${placeholder}(?![A-Za-z0-9+./_~=-]))(?:[A-Za-z0-9+./_~=-]|\[REDACTED\](?=[^\s"\']))`,
    'i'
  ),
  // Session tokens in URL queries (Jupyter login links, signed links).
  new RegExp(
    String.raw`[?&](?:token|access_token|api_key|apikey|password)=(?!${placeholder}(?![A-Za-z0-9%._~+/=-]))[A-Za-z0-9%._~+/=-]{8}`,
    'i'
  ),
  // Launch account stores (provider keys, disclosures) and route-check records, independent of file name.
  /"keys" *: *\{ *"(?:openai|anthropic)" *:|"disclosures" *: *\{ *"(?:contribution|byok)" *:|"format" *: *"route-check-v\d+"/,
  // Novelty index rows (local results paths, other participants' records), by their adjacent members.
  /"participantId" *: *"[^"]{1,128}" *, *"resultsPath" *:|"resultsPath" *: *(?:null|"[^"]{1,512}") *, *"noveltyCheck" *:/,
  // Launch account journals and pending novelty journals by envelope, in written or key-sorted order.
  /"accountId" *: *"[^"]{1,128}" *, *"(?:latest|invocations)" *:|"finishKey" *: *"[^"]{1,128}"|"version" *: *1 *, *"check" *: *(?:null|\{ *"(?:id|attemptId)")/,
  // Codex app-server notifications (item, thread, turn, command and account namespaces).
  /"method" *: *"(?:item|rawResponseItem|thread|turn|command|account|hook|fuzzyFileSearch|autoApprovalReview|externalAgentConfig)\/[A-Za-z/]{1,64}"/,
  // Provider event types. Claude's assistant/user frames are recognized by their own keys above.
  /"type" *: *"(?:response\.(?:output_text\.delta|created)|content_block_delta|message_start|stream_event)"|"object" *: *"chat\.completion\.chunk"/,
  // Server-sent event frames (a "data: " field), not a data: property in ordinary code.
  /(?<![\w{,.$:] ?)data: \{"(?:choices|type|id)":/,
].map((pattern) => new RegExp(pattern.source, pattern.flags + 'g'));

// A media-type key whose value is a string holds an embedded attachment, as in notebook outputs and
// attachments; a schema object under the same key (an OpenAPI response) is metadata. Text-based types are
// decoded and scanned like the rest of the file. Data URLs with a media type or parameters (even when
// wrapped after the comma), serialized Buffers, MIME transfer-encoded parts and encrypted armor hold bytes
// the scanner cannot read. A bare data:, is ordinary code (values[data:,0]).
const mediaKey =
  /"((?:application|audio|font|image|model|video)\/[a-z0-9.+-]{1,128})" *: *[["]|(?<![\w-])data:(?:(?:text|image|application|audio|video|font|model|multipart|message)\/[a-z0-9.+-]{1,128}(?:;[^;,\s"'<>]{1,128}){0,8}|(?:;[^;,\s"'<>]{1,128}){1,8}),|\{\\(?:pict|object|objdata)\b|"type" *: *"Buffer" *, *"data" *: *\[|"encoding" *: *"base64"|content-transfer-encoding *: *(?:base64|quoted-printable|x-uuencode)|-----BEGIN (?:PGP (?:MESSAGE|ARMORED FILE)|AGE ENCRYPTED FILE|ENCRYPTED [A-Z ]{1,24})-----/gi;
const textMedia = /^(?:image\/svg\+xml|application\/(?:json|javascript|xml|x-tex|x-latex|[a-z0-9.-]+\+(?:json|xml)))$/i;

// Client execution records named by their producers (repair replay, submission spool, prepared request).
const privateRecords = new Set(
  [
    refusedOutputFile,
    submissionLogFile,
    acceptedSubmissionFile,
    provisionalSubmissionFile,
    'request.pending.json',
    'preparation.lock',
    'launch-not-started.json',
    basename(routeCheckFile('.')),
    'settlement.json',
    'publication-intent.json',
    'publication-created.json',
    'publication-history.json',
    'publication-receipt.json',
    'publication-indexed.json',
    'publication-receipts',
    'publication-sync.json',
  ].map((name) => name.toLowerCase())
);

export function refusePrivateMaterial(): never {
  throw new Error('Publication refused because the package contains private material.');
}

function scanPublicationName(name: string): void {
  if (
    confidentialName.test(name) ||
    privateRecords.has(name.toLowerCase()) ||
    captureNamePattern.test(name.toLowerCase())
  )
    refusePrivateMaterial();
}

/** The public solve computation log keeps its snapshot path; its contents are still scanned. */
export function scanPublicationPath(path: string): void {
  const components = path.split(/[\\/]/);
  for (const [index, name] of components.entries()) {
    const publicLog = index === components.length - 2 && `${name}/${components[index + 1]}` === computationLogPath;
    if (!publicLog) scanPublicationName(name);
  }
}

/** A ZIP directory entry named like the public log's directory is checked as that log's parent. */
export function scanPublicationDirectory(path: string): void {
  const [logDirectory, logName] = computationLogPath.split('/');
  const directory = path.replace(/[\\/]+$/, '');
  scanPublicationPath(directory.split(/[\\/]/).at(-1) === logDirectory ? `${directory}/${logName}` : directory);
}

// Match complete protected texts across reads without retaining a whole file or paper-sized overlap.
function privateText(original: string) {
  const text = original.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const prefix = new Uint32Array(text.length);
  let matched = 0;
  for (let i = 1; i < text.length; i++) {
    while (matched && text[i] !== text[matched]) matched = prefix[matched - 1]!;
    if (text[i] === text[matched]) matched++;
    prefix[i] = matched;
  }
  return { text, prefix };
}

const overlapLength = 2048;
const lookahead = 128;

// One representation of a file: protected-text matching and signatures, with a retained overlap so a
// match split across reads is still decided.
class TextView {
  private offsets: number[];
  private trimmed = false;
  private overlap = '';
  private configOverlap = '';
  private configTrimmed = false;
  private referenceAtOverlap = false;
  private carriedReturn = false;
  private readonly patterns: ReturnType<typeof privateText>[];
  private readonly extra: RegExp[];
  constructor(patterns: ReturnType<typeof privateText>[], extra: RegExp[]) {
    this.patterns = patterns;
    this.extra = extra;
    this.offsets = patterns.map(() => 0);
  }
  clone() {
    return Object.assign(new TextView(this.patterns, this.extra), this, { offsets: [...this.offsets] });
  }
  read(chunk: string, final: boolean) {
    // Protected texts match across LF, CRLF and CR line endings, including a CRLF split across reads.
    let lines = (this.carriedReturn ? '\r' : '') + chunk;
    this.carriedReturn = !final && lines.endsWith('\r');
    lines = (this.carriedReturn ? lines.slice(0, -1) : lines).replace(/\r\n?/g, '\n');
    for (const [index, { text, prefix }] of this.patterns.entries()) {
      let matched = this.offsets[index]!;
      for (let i = 0; i < lines.length; i++) {
        if (!matched) {
          i = lines.indexOf(text[0]!, i);
          if (i < 0) break;
        }
        while (matched && text[matched] !== lines[i]) matched = prefix[matched - 1]!;
        if (text[matched] === lines[i]) matched++;
        if (matched === text.length) refusePrivateMaterial();
      }
      this.offsets[index] = matched;
    }
    // Fold JSON/header whitespace before retaining the overlap, including whitespace split across reads.
    const window = (this.overlap + chunk.replace(/[ \r\n\t]+/g, ' ')).replace(/ +/g, ' ');
    // After trimming, the first retained character is only context for word boundaries; matches start after it.
    const start = this.trimmed ? 1 : 0;
    // Decide a match only when lookahead context follows it. A deferred match lies wholly in the overlap.
    const decided = (match: RegExpExecArray | null) =>
      match && (final || match.index + match[0].length <= window.length - lookahead);
    for (mediaKey.lastIndex = start; ; ) {
      const match = mediaKey.exec(window);
      if (!decided(match)) break;
      if (!match![1] || !textMedia.test(match![1]))
        throw new Error('Publication refused because an embedded attachment cannot be inspected.');
    }
    // Carry only the URL context of the token that crosses the overlap boundary.
    this.referenceAtOverlap = checkSignedParameters(
      window,
      start,
      final ? Infinity : window.length - lookahead,
      Math.max(0, window.length - overlapLength),
      this.referenceAtOverlap
    );
    for (const pattern of signatures) {
      pattern.lastIndex = start;
      if (decided(pattern.exec(window))) refusePrivateMaterial();
    }
    if (this.extra.length === 0) {
      sourceCredential.lastIndex = start;
      if (decided(sourceCredential.exec(window))) refusePrivateMaterial();
    } else {
      // Scalar assignment belongs to the current line. The next key can follow an empty value.
      const configWindow = (this.configOverlap + lines.replace(/[ \t]+/g, ' ')).replace(/ +/g, ' ');
      for (const pattern of this.extra) {
        pattern.lastIndex = this.configTrimmed ? 1 : 0;
        const match = pattern.exec(configWindow);
        if (match && (final || match.index + match[0].length <= configWindow.length - lookahead))
          refusePrivateMaterial();
      }
      this.configTrimmed ||= configWindow.length > overlapLength;
      this.configOverlap = configWindow.slice(-overlapLength);
    }
    this.trimmed ||= window.length > overlapLength;
    this.overlap = window.slice(-overlapLength);
  }
}

// Scan the stored characters, and once the file has any ANSI escape also what a terminal displays:
// styling can split a credential on screen, while an OSC title or hyperlink target is only in the bytes.
class TextInspector {
  private raw: TextView;
  private display: TextView | null = null;
  private inAuthority = false;
  private schemeTail = '';
  private authorityPrefix = '';
  private previousText = '';
  private carriedStyle = '';
  constructor(raw: TextView) {
    this.raw = raw;
  }
  clone() {
    return Object.assign(new TextInspector(this.raw.clone()), this, {
      raw: this.raw.clone(),
      display: this.display?.clone() ?? null,
    });
  }
  read(chunk: string, final: boolean) {
    if (!this.display && chunk.includes('\x1b')) this.display = this.raw.clone();
    this.raw.read(chunk, final);
    if (this.display) {
      let styled = this.carriedStyle + chunk;
      this.carriedStyle = final
        ? ''
        : (/\x1b(?:\[[0-?]{0,32}[ -/]{0,8}|\][^\x07\x1b]{0,2048}\x1b?)?$/.exec(styled)?.[0] ?? '');
      styled = styled.slice(0, styled.length - this.carriedStyle.length);
      this.display.read(
        styled.replace(/\x1b(?:\[[0-?]{0,32}[ -/]{0,8}[@-~]|\][^\x07\x1b]{0,2048}(?:\x07|\x1b\\))/g, ''),
        final
      );
    }
    // The authority itself can be arbitrarily long. Keep its state until a separator ends it.
    const input = this.schemeTail + chunk;
    this.schemeTail = input.match(/:\/?$/)?.[0] ?? '';
    const available = input.slice(0, input.length - this.schemeTail.length);
    let cursor = 0;
    for (const match of available.matchAll(/:\/\/|[@/?#\s"'<>]/g)) {
      if (this.inAuthority)
        this.authorityPrefix = (this.authorityPrefix + available.slice(cursor, match.index)).slice(0, 5);
      if (match[0] === '@' && this.inAuthority && this.authorityPrefix !== 'git') refusePrivateMaterial();
      this.inAuthority = match[0] === '://';
      this.authorityPrefix =
        this.inAuthority &&
        /(?:^|[^a-z+.-])(?:git\+)?ssh$/i.test((this.previousText + available.slice(0, match.index)).slice(-12))
          ? ''
          : '!';
      cursor = match.index + match[0].length;
    }
    if (this.inAuthority) this.authorityPrefix = (this.authorityPrefix + available.slice(cursor)).slice(0, 5);
    this.previousText = (this.previousText + available).slice(-12);
  }
}

const entities: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

// Each layer decodes one JSON escape level and one XML/HTML entity level, so text a reader sees in a
// JSON string or an SVG/HTML document (A &lt; B) is matched. An unfinished escape or entity at a read
// boundary is held for the next read.
function escapeLayer() {
  let pending = '';
  return (chunk: string, final: boolean) => {
    const input = pending + chunk;
    pending = '';
    return input.replace(
      /\\(?:u[\da-fA-F]{4}|["\\/bfnrt])|&(?:lt|gt|amp|quot|apos|#\d{1,7}|#[xX][\da-fA-F]{1,6});|(?:\\(?:u[\da-fA-F]{0,3})?|&(?:[a-z]{0,4}|#\d{0,7}|#[xX][\da-fA-F]{0,6}))$/g,
      (token) => {
        if (token[0] === '&') {
          if (!token.endsWith(';')) {
            if (final) return token;
            pending = token;
            return '';
          }
          const name = token.slice(1, -1);
          if (name[0] !== '#') return entities[name]!;
          const hex = /^#[xX]/.test(name);
          const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
          return code <= 0x10ffff ? String.fromCodePoint(code) : token;
        }
        if (token.length === 1 || (token[1] === 'u' && token.length !== 6)) {
          if (final) return token;
          pending = token;
          return '';
        }
        return JSON.parse('"' + token + '"') as string;
      }
    );
  };
}

const escapeDepth = 8;

export function inspectPublicationEscapes(text: string, inspect: (view: string) => void): void {
  for (let depth = 0; depth < escapeDepth; depth++) {
    inspect(text);
    const decoded = escapeLayer()(text, true);
    if (decoded === text) return;
    text = decoded;
  }
  throw new Error('Publication refused because the text exceeds the supported escape depth.');
}

export function publicationScanner(exclusions: PublicationExclusions) {
  // A protected text that normalizes to nothing protects nothing; never let it match every file.
  const patterns = Array.from(new Set(exclusions.privateTexts), privateText).filter(({ text }) => text.length > 0);
  const hashes = new Set(exclusions.privateFileSha256.map((hash) => hash.toLowerCase()));
  if ([...hashes].some((hash) => !/^[a-f0-9]{64}$/.test(hash)))
    throw new Error('Invalid publication exclusion digest.');
  const checkDigest = (hash: string) => {
    if (hashes.has(hash)) refusePrivateMaterial();
  };
  return {
    checkDigest,
    checkTextDigest(text: string) {
      if (text) checkDigest(createHash('sha256').update(text).digest('hex'));
    },
    /** `config` marks a configuration file (YAML, TOML, INI, .env, properties), where bare scalars are values. */
    file(options: { config?: boolean } = {}) {
      const extra = options.config ? [sourceCredential, configCredential] : [];
      // Each serialization adds a layer: a solve log's write_stdin command holds JSON whose source text
      // holds escaped regex literals. Eight layers cover that with room; deeper text is refused. A deeper
      // layer starts only when decoding first changes the text; until then it would see identical input,
      // so it starts from a copy of the layer above.
      const layers = [{ inspect: new TextInspector(new TextView(patterns, extra)), decode: escapeLayer() }];
      return (chunk?: string) => {
        const final = chunk === undefined;
        let text = chunk ?? '';
        for (let depth = 0; depth < layers.length; depth++) {
          const layer = layers[depth]!;
          const decoded = layer.decode(text, final);
          if (decoded !== text && depth === layers.length - 1) {
            if (layers.length === escapeDepth)
              throw new Error('Publication refused because the text exceeds the supported escape depth.');
            layers.push({ inspect: layer.inspect.clone(), decode: escapeLayer() });
          }
          layer.inspect.read(text, final);
          text = decoded;
        }
      };
    },
  };
}

/** Scans a derived display or transport value with the same exclusions as the package. */
export function publicationTextCheck(scan: ReturnType<typeof publicationScanner>): (value: string) => void {
  return (value) => {
    scan.checkTextDigest(value);
    const inspect = scan.file();
    inspect(value);
    inspect();
  };
}
