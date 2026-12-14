import {
  canonicalTransportJson,
  transportLimits,
  compareEvidencePaths,
  transportPathKey,
  type snapshotEntrySchema,
  compactSolveLimits,
} from '@coldharvest/contracts/go-v1';
import type { z } from 'zod';
import { digest } from '../providers/storage.ts';
import type { publicComputation } from './computation-evidence.ts';
import { selectCompactFiles } from '../providers/compact.ts';
import { ProviderError } from '../providers/types.ts';

export type SnapshotEntry = z.infer<typeof snapshotEntrySchema>;
export type SnapshotFile = {
  path: string;
  bytes: Buffer;
  provenance?: SnapshotEntry['provenance'];
};
type Capture = {
  log: SnapshotEntry['artifact'];
  files: NonNullable<ReturnType<typeof publicComputation>>['files'];
};
const conflicts = (name: string, files: readonly SnapshotFile[]) => {
  const key = transportPathKey(name);
  return files.some((file) => {
    const other = transportPathKey(file.path);
    return key === other || key.startsWith(other + '/') || other.startsWith(key + '/');
  });
};

export function snapshotResultPath(files: readonly SnapshotFile[], base = 'result'): string {
  let name = `${base}.json`,
    suffix = 0;
  // Captures can fill all 255 bytes of a basename. A numeric suffix stays bounded
  // even when every valid underscore-prefixed legacy metadata name is occupied.
  while (conflicts(name, files)) name = `${base}-${++suffix}.json`;
  return name;
}

/** Prefer final retained research bytes. Full model-returned copies remain in the immutable output archive. */
export function snapshotFiles(
  returned: readonly { path: string; text: string }[],
  provider: string,
  capture?: Capture
): SnapshotFile[] {
  const files: SnapshotFile[] = [];
  for (const file of [...(capture?.files ?? [])].sort((a, b) => compareEvidencePaths(a.shownPath, b.shownPath))) {
    const source = file.provenance;
    if (!source || source.root !== 'research') continue;
    let name =
      provider === 'anthropic' && file.shownPath.startsWith('scratch/')
        ? file.shownPath.slice('scratch/'.length)
        : file.shownPath;
    // Public aliases can collide after removing an adapter prefix. Preserve both byte streams.
    for (let suffix = 0; conflicts(name, files); suffix++) name = 'captured-' + digest(file.shownPath) + '-' + suffix;
    const binding = {
      computationLog: capture!.log,
      path: file.shownPath,
      original: source.original,
      execution: 'unverified' as const,
    };
    files.push({
      path: name,
      bytes: file.bytes,
      provenance:
        source.transformation === 'none'
          ? { origin: 'final_capture', ...binding }
          : { origin: 'derived_capture', ...binding, transformation: 'host_path_redaction' },
    });
  }
  for (const file of returned) {
    // A model copy cannot replace captured bytes or turn a captured file into a directory.
    if (conflicts(file.path, files)) continue;
    files.push({
      path: file.path,
      bytes: Buffer.from(file.text),
      provenance: { origin: 'model_returned', execution: 'unverified' },
    });
  }
  return files.sort((a, b) => compareEvidencePaths(a.path, b.path));
}

/** Compact manifests publish only explicit selections, bound to the immutable captured log. */
export function compactSnapshotFiles(
  selected: readonly { path: string }[],
  provider: string,
  capture?: Capture
): SnapshotFile[] {
  const captured = capture?.files.map((file) => ({
    ...file,
    root: file.provenance?.root,
    byteLength: file.provenance?.original.byteLength ?? -1,
  }));
  return selectCompactFiles(selected, provider, captured)
    .map((file, index) => {
      const source = file.provenance!;
      // Aliases hide private host-path spellings. They cannot be promoted back to a public selection name.
      if (
        file.shownPath !== file.path ||
        file.bytes.length > compactSolveLimits.fileBytes ||
        (source.transformation === 'none' &&
          (digest(file.bytes) !== source.original.sha256 || file.bytes.length !== source.original.byteLength))
      )
        throw new ProviderError('invalid_output');
      const binding = {
        computationLog: capture!.log,
        path: file.shownPath,
        original: source.original,
        execution: 'unverified' as const,
      };
      return {
        path: selected[index]!.path,
        bytes: file.bytes,
        provenance:
          source.transformation === 'none'
            ? { origin: 'final_capture' as const, ...binding }
            : { origin: 'derived_capture' as const, ...binding, transformation: 'host_path_redaction' as const },
      };
    })
    .sort((a, b) => compareEvidencePaths(a.path, b.path));
}

export function snapshotFits(entries: readonly SnapshotEntry[]): boolean {
  return (
    entries.length <= transportLimits.snapshotEntries &&
    entries.reduce((sum, entry) => sum + entry.artifact.byteLength, 0) <= transportLimits.snapshotBytes &&
    Buffer.byteLength(JSON.stringify({ manifestVersion: 1, entries, manifestSha256: '0'.repeat(64) })) <=
      transportLimits.manifestBytes
  );
}

/** All artifacts have already been retained. Bound only the readable snapshot, always keeping its result. */
export function selectSnapshotEntries(entries: readonly SnapshotEntry[]) {
  if (snapshotFits(entries)) return null;
  const relativePath = snapshotResultPath(
    entries.map((entry) => ({ path: entry.relativePath, bytes: Buffer.alloc(0) })),
    'snapshot-selection'
  );
  for (let count = entries.length; count >= 1; count--) {
    const selected = entries.slice(0, count);
    const bytes = Buffer.from(
      canonicalTransportJson({
        format: 'snapshot-selection-v1',
        note: 'This snapshot is a bounded selection. Omitted snapshot entries remain in the complete research archive; this is not a capture omission.',
        selectedPaths: selected.map((entry) => entry.relativePath),
        omitted: entries.slice(count),
      })
    );
    const metadata: SnapshotEntry = {
      relativePath,
      artifact: { id: '00000000-0000-4000-8000-000000000000', sha256: digest(bytes), byteLength: bytes.length },
    };
    if (snapshotFits([...selected, metadata])) return { selected, metadata, bytes };
  }
  throw new Error('Result and selection metadata exceed snapshot capacity');
}
