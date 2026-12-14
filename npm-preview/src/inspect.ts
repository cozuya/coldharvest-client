import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const METADATA_LIMIT = 1024 * 1024;
const ENTRY_LIMIT = 10000;

class InputError extends Error {}

export interface Summary {
  problemNo?: number;
  title?: string;
  status?: string;
  scientificOutcome?: string;
  stages?: { role?: string; state?: string }[];
}

export interface Inspection {
  summary?: Summary;
  issues: string[];
  files: { name: string; status: 'ok' | 'mismatch' | 'missing' | 'unsafe or unreadable' }[];
  exitCode: 0 | 1 | 2;
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InputError('Expected an object.');
  return value as Record<string, unknown>;
}

// Only these display fields cross the inspection/UI boundary. Raw evidence, identifiers,
// identity objects, failure payloads and unknown summary fields are never returned.
function summaryFields(value: unknown): Summary {
  const source = record(value);
  const result: Summary = {};
  if (source.problemNo !== undefined) {
    if (typeof source.problemNo !== 'number' || !Number.isSafeInteger(source.problemNo) || source.problemNo < 1)
      throw new InputError('Invalid problem number.');
    result.problemNo = source.problemNo;
  }
  for (const key of ['title', 'status', 'scientificOutcome'] as const) {
    const field = source[key];
    if (field !== undefined) {
      if (typeof field !== 'string' || field.length > 4096) throw new InputError('Invalid summary field.');
      result[key] = field;
    }
  }
  if (source.stages !== undefined) {
    if (!Array.isArray(source.stages) || source.stages.length > 1000) throw new InputError('Invalid stages.');
    result.stages = source.stages.map((value: unknown) => {
      const stage = record(value);
      const selected: { role?: string; state?: string } = {};
      for (const key of ['role', 'state'] as const) {
        const field = stage[key];
        if (field !== undefined) {
          if (typeof field !== 'string' || field.length > 4096) throw new InputError('Invalid stage field.');
          selected[key] = field;
        }
      }
      return selected;
    });
  }
  return result;
}

function relativeName(name: string): string {
  // GNU sha256sum may prefix names with ./; backslash escapes and Windows device/ADS
  // names are deliberately unsupported. Apply the same portable rules on every OS.
  const normalized = name.startsWith('./') ? name.slice(2) : name;
  const parts = normalized.split('/');
  if (
    !normalized ||
    normalized.length > 4096 ||
    /[\\:\p{Cc}\p{Cf}]/u.test(normalized) ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        /[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)
    )
  )
    throw new InputError('Unsafe manifest path.');
  return normalized;
}

function checkedPath(root: string, name: string): fs.Stats {
  let current = root;
  const parts = name.split('/');
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new InputError('Unsafe directory.');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new InputError('Symlinks are not supported.');
    if (index === parts.length - 1) {
      if (!stat.isFile() || stat.nlink > 1) throw new InputError('Expected a regular, unlinked file.');
      return stat;
    }
    if (!stat.isDirectory()) throw new InputError('Expected a directory.');
  }
  throw new InputError('Missing filename.');
}

function readSafe<T>(root: string, name: string, action: (fd: number, size: number) => T): T {
  const before = checkedPath(root, name);
  const fd = fs.openSync(
    path.join(root, name),
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
  );
  try {
    const opened = fs.fstatSync(fd);
    const afterOpen = checkedPath(root, name);
    if (
      !opened.isFile() ||
      opened.nlink > 1 ||
      before.dev !== opened.dev ||
      before.ino !== opened.ino ||
      afterOpen.dev !== opened.dev ||
      afterOpen.ino !== opened.ino
    )
      throw new InputError('File changed while opening.');
    const result = action(fd, opened.size);
    const afterRead = fs.fstatSync(fd);
    if (opened.size !== afterRead.size || opened.mtimeMs !== afterRead.mtimeMs || opened.ctimeMs !== afterRead.ctimeMs)
      throw new InputError('File changed while reading.');
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

function metadata(root: string, name: string): string {
  return readSafe(root, name, (fd, size) => {
    if (size > METADATA_LIMIT) throw new InputError('Metadata exceeds 1 MiB.');
    const buffer = Buffer.alloc(METADATA_LIMIT + 1);
    let count = 0;
    while (count < buffer.length) {
      const bytes = fs.readSync(fd, buffer, count, buffer.length - count, null);
      if (!bytes) break;
      count += bytes;
    }
    if (count > METADATA_LIMIT) throw new InputError('Metadata exceeds 1 MiB.');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, count));
  });
}

function digest(root: string, name: string): string {
  return readSafe(root, name, (fd) => {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let bytes: number;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
    return hash.digest('hex');
  });
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function inspect(directory: string): Inspection {
  const result: Inspection = { issues: [], files: [], exitCode: 0 };
  let root: string;
  try {
    const supplied = path.resolve(directory);
    if (!fs.lstatSync(supplied).isDirectory()) throw new InputError('Expected a directory.');
    root = fs.realpathSync(supplied);
  } catch {
    return {
      ...result,
      issues: ['Cannot inspect directory: expected an accessible directory, not a symlink.'],
      exitCode: 2,
    };
  }
  try {
    result.summary = summaryFields(JSON.parse(metadata(root, 'run-summary.json')));
  } catch (error) {
    if (missing(error)) result.issues.push('run-summary.json is absent; summary unavailable.');
    else {
      result.issues.push('run-summary.json is malformed, oversized, unsafe or unreadable.');
      result.exitCode = 2;
    }
  }
  let entries: { name: string; hash: string }[];
  try {
    const lines = metadata(root, 'SHA256SUMS').split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    if (!lines.length || lines.length > ENTRY_LIMIT) throw new InputError('Invalid manifest size.');
    const names = new Set<string>();
    entries = lines.map((line, index) => {
      const match = /^([a-fA-F0-9]{64}) [ *](.+)$/.exec(line);
      if (!match) throw new InputError(`Invalid SHA256SUMS row ${index + 1}.`);
      let name: string;
      try {
        name = relativeName(match[2]!);
      } catch {
        throw new InputError(`Unsafe SHA256SUMS path at row ${index + 1}.`);
      }
      if (names.has(name)) throw new InputError(`Duplicate SHA256SUMS path at row ${index + 1}.`);
      names.add(name);
      return { name, hash: match[1]!.toLowerCase() };
    });
  } catch (error) {
    result.issues.push(error instanceof InputError ? error.message : 'SHA256SUMS is missing, unsafe or unreadable.');
    result.exitCode = 2;
    return result;
  }
  for (const entry of entries) {
    let status: Inspection['files'][number]['status'];
    try {
      status = digest(root, entry.name) === entry.hash ? 'ok' : 'mismatch';
    } catch (error) {
      status = missing(error) ? 'missing' : 'unsafe or unreadable';
    }
    result.files.push({ name: entry.name, status });
    if (status !== 'ok' && result.exitCode === 0) result.exitCode = 1;
  }
  return result;
}
