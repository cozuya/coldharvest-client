import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { userInfo } from 'node:os';
import { isStagedFile, publishImmutable, settlePublishedFile } from '../persistence/atomic-file.ts';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalTransportJson, idSchema, runtimeCapabilityHeading } from '@coldharvest/contracts/go-v1';
import {
  ProviderError,
  providerLimits,
  launchOf,
  launchRequestSchema,
  requestSchema,
  type AnyRequest,
  type AnyResearch,
  type PreparedExecution,
  type LaunchPrepared,
  type ExecutionOutcome,
} from './types.ts';

export function digest(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
// The workflow verifies the server's solve assembly before dispatch. Each component is independently
// private even when an output does not repeat the complete assembled input. Offsets are UTF-8 bytes.
export function privateInputTexts(request: AnyRequest): string[] {
  const bytes = Buffer.from(request.system);
  return [
    request.system,
    request.user,
    // Appended runtime data must not weaken protection of the original private user context.
    request.user.split('\n\n' + runtimeCapabilityHeading)[0]!,
    ...(request.task.solveInput?.components ?? []).map((component) =>
      bytes.subarray(component.offset, component.offset + component.byteLength).toString('utf8')
    ),
  ].filter((text) => text.length > 0);
}
/**
 * The most capture files one execution's receipt lists. An API-key execution writes four per provider
 * request (its input, the HTTP exchange, the response and the assistant content), and the go-v2 contract's
 * highest request ceiling is 512.
 */
export const captureInventoryLimit = 4 * 512 + 64;
/**
 * What a request sends a provider, measured against the input limit: a go-v2.2 task's `exclusions` (#67 H05) are
 * local validation metadata, a copy of lists its input already carries, and are not counted twice.
 */
function providerInput(value: unknown): unknown {
  const launch = (value as { task?: { launch?: Record<string, unknown> } }).task?.launch;
  if (!launch || !('exclusions' in launch)) return value;
  const { exclusions: _exclusions, ...sent } = launch;
  const request = value as { task: Record<string, unknown> };
  return { ...request, task: { ...request.task, launch: sent } };
}
/** The most tool names a receipt lists: the contract's highest execution tool ceiling, with room to spare. */
export const observedToolsLimit = 1024;
export const captureNamePattern =
  /^(?:stdout|stderr)\.ndjson$|^response-\d+\.(?:(?:pending|finalizing)\.)?sse$|^(?:assistant|http|capture|submission)-\d+\.json$/;
export const quarantinedNamePattern = /^response-\d+\.(?:pending|finalizing)\.sse$/;
// A fixed, path-free cause: another preparer's claim on this execution ID was never released.
export const preparationClaimHeld = 'an earlier preparation still holds this execution';
// Everything a preparation writes into its execution directory before the exclusive dispatch marker.
const preparationFiles = [
  'preparation.lock',
  'request.pending.json',
  'system.txt',
  'runtime-capabilities.json',
  'statement-check-context.json',
  // V3: the approved main file a proof's submit tool compares with (`approvedMainFile`).
  'approved-main.json',
  'prepared.json',
];
/**
 * Whether an execution directory holds anything beyond its preparation. Dispatch writes its marker,
 * then captures, harness, usage, submission, computation and runtime records and the outcome. Any of
 * them can outlive the marker and the outcome and may describe billable provider work, so every name
 * that a preparation does not write counts as started. A preparation also runs local capability probes
 * here, and this directory is the native tools' TMPDIR: across 115 retained executions the only other
 * name was Claude Code's empty `claude-<uid>` directory, which proves nothing either way.
 */
export async function executionMayHaveStarted(directory: string): Promise<boolean> {
  const names = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const uid = process.getuid?.();
  for (const name of names) {
    if (
      name === '.native-config' ||
      preparationFiles.some((file) => name === file || isStagedFile(name, file)) ||
      /^\.(?:sandbox-check|harness-schema)-/u.test(name)
    )
      continue;
    if (uid === undefined || name !== 'claude-' + uid) return true;
    const temporary = path.join(directory, name);
    try {
      const info = await fs.lstat(temporary);
      if (!info.isDirectory() || info.uid !== uid) return true;
      const contents = await fs.opendir(temporary);
      try {
        if (await contents.read()) return true;
      } finally {
        await contents.close();
      }
    } catch {
      return true;
    }
  }
  return false;
}
export async function readCapture(directory: string, name: string): Promise<Buffer> {
  if (!captureNamePattern.test(name)) throw new ProviderError('storage');
  await privateDirectory(directory);
  const file = await fs.open(
    path.join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size > providerLimits.streamBytes
    )
      throw new ProviderError('storage');
    const bytes = await file.readFile();
    if (bytes.length > providerLimits.streamBytes) throw new ProviderError('storage');
    return bytes;
  } finally {
    await file.close();
  }
}
/**
 * Reads a private capture's lines from its end, a bounded chunk at a time, until `visit` returns a value; that value,
 * or null at the start of the file. The capture is checked as `readCapture` checks it; at most one chunk and one line
 * are held at once.
 */
export async function findInCaptureFromEnd<T>(
  directory: string,
  name: string,
  visit: (line: string) => T | null,
  chunkBytes = 1024 * 1024
): Promise<T | null> {
  if (!captureNamePattern.test(name)) throw new ProviderError('storage');
  await privateDirectory(directory);
  const file = await fs.open(
    path.join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size > providerLimits.streamBytes
    )
      throw new ProviderError('storage');
    // `pending`: the rest of a line whose beginning lies in an earlier chunk, as slices in file order. #156 U3f-3: a
    // line spanning many chunks is assembled once, when its beginning is found, not again for every chunk.
    let end = info.size,
      pendingBytes = 0;
    const pending: Buffer[] = [];
    while (end > 0) {
      const start = Math.max(0, end - chunkBytes);
      const chunk = Buffer.alloc(end - start);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
      if (bytesRead !== chunk.length) throw new ProviderError('storage');
      // (A negative offset would search from the end: the line at offset 0 ends the loop.)
      let cut = chunk.length;
      for (let at = chunk.lastIndexOf(0x0a, cut - 1); at >= 0; at = chunk.lastIndexOf(0x0a, cut - 1)) {
        const line = pending.length
          ? Buffer.concat([chunk.subarray(at + 1, cut), ...pending])
          : chunk.subarray(at + 1, cut);
        pending.length = 0;
        pendingBytes = 0;
        const found = visit(line.toString('utf8'));
        if (found !== null) return found;
        cut = at;
        if (cut === 0) break;
      }
      pending.unshift(chunk.subarray(0, cut));
      pendingBytes += cut;
      if (pendingBytes > providerLimits.streamBytes) throw new ProviderError('storage');
      end = start;
    }
    return pendingBytes ? visit(Buffer.concat(pending).toString('utf8')) : null;
  } finally {
    await file.close();
  }
}
export async function privateDirectory(directory: string, create = false): Promise<void> {
  if (process.platform === 'win32') throw new ProviderError('unsupported_capability');
  if (create) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    throw new ProviderError('storage');
}
/**
 * #156 (c#153): no other account can rename a folder above `folder` (a resolved path) and put its own in its place.
 * Each belongs to this account or the system (root, or, inside a user namespace, the unmapped owner the kernel shows
 * for the host's system folders), and one that others can write to has the sticky bit. Group write is allowed only for
 * this account's own private group (its name, no other members).
 */
export async function unreplaceableAncestors(folder: string): Promise<void> {
  if (process.platform === 'win32') return;
  const uid = process.getuid?.();
  const trusted = new Set([uid, 0]);
  const overflow = await namespaceOverflowUid();
  if (overflow !== null) trusted.add(overflow);
  let ownGroup: boolean | undefined;
  for (let current = path.dirname(folder); ; current = path.dirname(current)) {
    const info = await fs.lstat(current);
    if (!info.isDirectory() || !trusted.has(info.uid)) throw new Error('replaceable');
    const sticky = (info.mode & 0o1000) !== 0;
    if (info.mode & 0o002 && !sticky) throw new Error('replaceable');
    if (info.mode & 0o020 && !sticky && !(ownGroup ??= await privateGroup(info.gid))) throw new Error('replaceable');
    if (path.dirname(current) === current) return;
  }
}
/** Inside a Linux user namespace that does not map every id, the id the kernel shows for an unmapped owner. */
async function namespaceOverflowUid(): Promise<number | null> {
  if (process.platform !== 'linux') return null;
  const map = await fs.readFile('/proc/self/uid_map', 'utf8').catch(() => null);
  if (map === null || /^\s*0\s+0\s+4294967295\s*$/.test(map)) return null;
  const overflow = await fs.readFile('/proc/sys/kernel/overflowuid', 'utf8').catch(() => '65534');
  const id = Number(overflow.trim());
  return Number.isInteger(id) ? id : null;
}
/** Whether `gid` is this account's own group: named for it, with no member and no other account's primary group. */
async function privateGroup(gid: number): Promise<boolean> {
  if (gid !== process.getgid?.()) return false;
  const [groups, users] = await Promise.all(
    ['/etc/group', '/etc/passwd'].map((file) => fs.readFile(file, 'utf8').catch(() => ''))
  );
  const name = userInfo().username;
  const entry = groups!
    .split('\n')
    .map((line) => line.split(':'))
    .find((fields) => Number(fields[2]) === gid);
  if (!entry || entry[0] !== name || (entry[3] ?? '').trim() !== '') return false;
  return users!
    .split('\n')
    .map((line) => line.split(':'))
    .every((fields) => fields.length < 4 || Number(fields[3]) !== gid || fields[0] === name);
}
export async function writeExclusive(directory: string, name: string, value: string): Promise<void> {
  await privateDirectory(directory);
  const file = await fs.open(path.join(directory, name), 'wx', 0o600);
  try {
    await file.writeFile(value);
    await file.sync();
  } finally {
    await file.close();
  }
  const parent = await fs.open(directory, constants.O_RDONLY);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
export async function readPrivateBytes(
  directory: string,
  name: string,
  maxBytes = providerLimits.streamBytes
): Promise<Buffer> {
  await privateDirectory(directory);
  if (
    name === 'prepared.json' ||
    name === 'request.pending.json' ||
    name === 'system.txt' ||
    name === 'runtime-capabilities.json' ||
    name === 'statement-check-context.json'
  )
    await settlePublishedFile(directory, name);
  const file = await fs.open(
    path.join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink > 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > maxBytes
    )
      throw new ProviderError('storage');
    const bytes = await file.readFile();
    if (bytes.length > maxBytes) throw new ProviderError('storage');
    return bytes;
  } finally {
    await file.close();
  }
}
export async function readPrivate(directory: string, name: string, maxBytes?: number): Promise<string> {
  return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(
    await readPrivateBytes(directory, name, maxBytes)
  );
}
export function validateRequest<R extends AnyRequest>(value: R): R {
  const parsed = ('launch' in value.task ? launchRequestSchema : requestSchema).safeParse(value);
  if (!parsed.success) throw new ProviderError('unsupported_capability');
  try {
    if (Buffer.byteLength(canonicalTransportJson(providerInput(parsed.data))) > providerLimits.inputBytes)
      throw new ProviderError('unsupported_capability');
  } catch {
    throw new ProviderError('unsupported_capability');
  }
  return parsed.data as R;
}
/**
 * A computation execution's private scratch directory: beside the executions root, never inside an execution's
 * evidence directory (see the subscription executor). The submit tool reads a formalizer's project there (verify V1).
 */
export const executionScratchDirectory = (executionsRoot: string, executionId: string): string =>
  path.join(path.dirname(executionsRoot), 'scratch', executionId);

/**
 * #192: whether the unprepared request in `directory` is this launch task's, for the same execution, with the other
 * computation choice.
 */
async function computationChoiceChanged(directory: string, request: AnyRequest): Promise<boolean> {
  const launch = launchOf(request);
  if (!launch) return false;
  let existing: {
    executionId?: unknown;
    task?: { id?: unknown; kind?: unknown; launch?: { computationOff?: unknown } };
  } | null;
  try {
    existing = JSON.parse(await readPrivate(directory, 'request.pending.json'));
  } catch {
    return false;
  }
  const before = existing?.task?.launch;
  return (
    existing?.executionId === request.executionId &&
    existing.task?.id === request.task.id &&
    existing.task?.kind === request.task.kind &&
    !!before &&
    typeof before === 'object' &&
    !before.computationOff !== !launch.computationOff
  );
}
export async function prepareDirectory(
  root: string,
  request: AnyRequest
): Promise<{ directory: string; release: () => Promise<void> }> {
  const { executionId } = request;
  if (!idSchema.safeParse(executionId).success) throw new ProviderError('storage');
  await privateDirectory(root, true);
  const directory = path.join(root, executionId);
  await fs.mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await privateDirectory(directory);
  const claim = canonicalTransportJson({ owner: randomUUID(), pid: process.pid, createdAt: new Date().toISOString() });
  // A crashed claimant remains blocked until B08 reconciliation; no stealing another preparer.
  await writeExclusive(directory, 'preparation.lock', claim).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'EEXIST' ? new ProviderError('storage', preparationClaimHeld) : error;
  });
  const release = async () => {
    try {
      if ((await readPrivate(directory, 'preparation.lock')) !== claim) throw new ProviderError('storage');
      await fs.unlink(path.join(directory, 'preparation.lock'));
      const parent = await fs.open(directory, constants.O_RDONLY);
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } catch {
      throw new ProviderError('storage');
    }
  };
  try {
    for (const name of ['prepared.json', 'dispatch.json', 'outcome.json', 'outcome.pending']) {
      const existing = await fs.lstat(path.join(directory, name)).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (existing) throw new ProviderError('unknown');
    }
    // An identical failed setup may retry. Do not replace bytes from a changed or corrupt request, except (#192) a
    // solve's change between computing and not: a host whose sandbox cannot start (or no longer can) prepares the same
    // solve without computation, or with it again. Such a request was never prepared, so never registered or
    // dispatched (the checks above); an earlier client wrote it before it found that the sandbox could not start.
    const fallback = await computationChoiceChanged(directory, request);
    const files = [
      ['request.pending.json', canonicalTransportJson(request)],
      ['system.txt', request.system],
    ];
    // The request, which says which choice it holds, is replaced last: a replacement cut off part-way is finished by
    // the next preparation.
    for (const [name, value] of fallback ? files.reverse() : files) {
      let existing: string | null;
      try {
        existing = await readPrivate(directory, name!);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') existing = null;
        else throw error;
      }
      if (existing === null) await publishImmutable(directory, name!, Buffer.from(value!));
      else if (existing !== value) {
        if (!fallback) throw new ProviderError('storage');
        await fs.unlink(path.join(directory, name!));
        await publishImmutable(directory, name!, Buffer.from(value!));
      }
    }
    return { directory, release };
  } catch (error) {
    await release();
    throw error;
  }
}
/** Read an exact launch preparation by its recorded execution identity. No provider is probed. */
export async function loadLaunchPrepared(root: string, executionId: string): Promise<LaunchPrepared | null> {
  const directory = path.join(root, idSchema.parse(executionId));
  try {
    const value = JSON.parse(await readPrivate(directory, 'prepared.json')) as LaunchPrepared;
    const request = launchRequestSchema.parse(value.request);
    if (value.directory !== directory || request.executionId !== executionId) throw new ProviderError('storage');
    return { ...value, request };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export async function savePrepared(prepared: PreparedExecution<AnyRequest>): Promise<void> {
  await privateDirectory(prepared.directory);
  await publishImmutable(prepared.directory, 'prepared.json', Buffer.from(canonicalTransportJson(prepared)));
}
export async function checkPrepared(root: string, prepared: PreparedExecution<AnyRequest>): Promise<void> {
  if (
    !idSchema.safeParse(prepared.request.executionId).success ||
    prepared.directory !== path.join(root, prepared.request.executionId)
  )
    throw new ProviderError('storage');
  if (
    digest(prepared.input) !== prepared.inputSha256 ||
    (await readPrivate(prepared.directory, 'prepared.json')) !== canonicalTransportJson(prepared) ||
    (await readPrivate(prepared.directory, 'system.txt')) !== prepared.request.system
  )
    throw new ProviderError('storage');
}
export async function saveOutcome(
  prepared: PreparedExecution<AnyRequest>,
  outcome: ExecutionOutcome<AnyResearch>
): Promise<void> {
  // Bind the terminal receipt to the evidence that existed when it was saved. Later
  // cache loss must not silently turn a partial archive into a completed one.
  const captures = [];
  for (const name of (await fs.readdir(prepared.directory)).filter((name) => captureNamePattern.test(name)).sort()) {
    const bytes = await readCapture(prepared.directory, name);
    captures.push({ name, sha256: digest(bytes), byteLength: bytes.length });
  }
  if (captures.length > captureInventoryLimit) throw new ProviderError('storage');
  const bytes = canonicalTransportJson({
    inputSha256: prepared.inputSha256,
    outcomeSha256: digest(canonicalTransportJson(outcome)),
    outcome,
    captures,
    capturesSha256: digest(canonicalTransportJson(captures)),
  });
  // Incomplete writes retain their bytes but never appear as a returned receipt to recovery.
  await writeExclusive(prepared.directory, 'outcome.pending', bytes);
  await fs.rename(path.join(prepared.directory, 'outcome.pending'), path.join(prepared.directory, 'outcome.json'));
  const parent = await fs.open(prepared.directory, constants.O_RDONLY);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}
