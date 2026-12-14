// Verify V1 (CH-119): the formalizer's submission is audited as the final checker will audit it, while the model
// can still repair it. check-lean.sh builds one file and never runs the source audit, so a proof could pass every
// in-loop check and still be refused before its build.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { scratchDirectory, scratchFile } from '../providers/computation.ts';
import { executionScratchDirectory, readPrivate } from '../providers/storage.ts';
import { z } from 'zod';
import { approvedMainFindings } from './verification-main-file.ts';
import {
  auditVerificationSource,
  forbiddenSourceCause,
  isVerificationSourcePath,
  maxVerificationSourceBytes,
  maxVerificationSourceDepth,
  maxVerificationSources,
  verificationModuleName,
} from './verification-snapshot.ts';

/** V3: the approved main file a proof's main file must keep, written beside the preparation before dispatch. */
export const approvedMainFile = 'approved-main.json';
export const approvedMainSchema = z.strictObject({
  relativePath: z.string().min(1),
  declaration: z.string().min(1),
  source: z.string(),
});

/** Shown at most this many files' findings; the rest are counted. */
const shownFindings = 12;
const maxEntries = 20_000;

/**
 * The final checker's refusals for the Lean files the formalizer left in its working directory, one per file in
 * path order, in the checker's own words and with its repair hints; empty when the audit passes. The files read
 * are those the final capture would treat as project modules, within its module count and project byte budget.
 * The model can still write to the directory while it is read: every directory and file is opened pinned, without
 * following a link, and a file is read only if it is still a regular file within the budget. A tree the capture
 * would refuse by its shape or size is left to the capture: this check reports only what the audit would refuse.
 */
export async function submittedSourceFindings(executionDirectory: string): Promise<string[]> {
  const scratch = executionScratchDirectory(path.dirname(executionDirectory), path.basename(executionDirectory));
  // The scratch directory itself is opened without following a link, as the final capture opens it.
  const info = await fs.lstat(scratch).catch(() => null);
  if (!info?.isDirectory()) return [];
  const root = scratch;
  const modules: { relativePath: string; parts: Buffer[] }[] = [];
  const pending: Buffer[][] = [[]];
  let entries = 0;
  // A tree read only in part cannot show that the main file is missing.
  let partial = false;
  walk: while (pending.length) {
    const parts = pending.pop()!;
    if (parts.length > maxVerificationSourceDepth) continue;
    const opened = await scratchDirectory(root, parts).catch(() => null);
    if (!opened) continue;
    try {
      // Streamed, so the entry limit also bounds what is held in memory.
      for await (const entry of await fs.opendir(opened.location)) {
        if (++entries > maxEntries) {
          partial = true;
          break walk;
        }
        // A dot-named part is never a project source (.lake, the checker's own files, a harness temp directory).
        if (entry.name.startsWith('.')) continue;
        const childParts = [...parts, Buffer.from(entry.name)];
        const relativePath = childParts.map((part) => part.toString()).join('/');
        if (entry.isDirectory()) pending.push(childParts);
        else if (entry.isFile() && isVerificationSourcePath(relativePath)) {
          try {
            verificationModuleName(relativePath);
          } catch {
            continue;
          }
          modules.push({ relativePath, parts: childParts });
          if (modules.length >= maxVerificationSources) {
            partial = true;
            break walk;
          }
        }
      }
    } catch {
      // A directory that changed while it was listed is left to the final capture.
    } finally {
      await opened.handle?.close();
    }
  }
  const findings: string[] = [];
  // V3: the approved main file is checked against its approved text, as the final table check would refuse it.
  const approved = await readPrivate(executionDirectory, approvedMainFile)
    .then((text) => approvedMainSchema.parse(JSON.parse(text)))
    .catch(() => null);
  let mainSeen = false;
  let budget = maxVerificationSourceBytes;
  for (const { relativePath, parts } of modules.sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1))) {
    const bytes = await readPinned(root, parts, budget);
    if (bytes === 'over') {
      partial = true;
      break;
    }
    if (!bytes) continue;
    budget -= bytes.byteLength;
    if (approved && relativePath === approved.relativePath) {
      mainSeen = true;
      let text: string | null = null;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        // The audit below reports a file that is not UTF-8.
      }
      if (text !== null)
        findings.push(...(approvedMainFindings(approved.source, text, approved.declaration, relativePath) ?? []));
    }
    let audit: ReturnType<typeof auditVerificationSource>;
    try {
      audit = auditVerificationSource(bytes, false);
    } catch {
      findings.push(relativePath + ': Lean source syntax could not be safely audited.');
      continue;
    }
    if (audit.forbidden) findings.push(forbiddenSourceCause(relativePath, audit));
  }
  if (approved && !mainSeen && !partial)
    findings.push(approved.relativePath + ': the approved main file is missing. Restore it from approvedMain.');
  return findings;
}

/** A regular file's bytes, read through a pinned no-follow handle and never past `limit`; 'over' past it. */
async function readPinned(root: string, parts: readonly Buffer[], limit: number): Promise<Buffer | null | 'over'> {
  const handle = await scratchFile(root, parts).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.size > limit) return 'over';
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    // A file that grew while it was read is left to the final capture.
    return length > info.size ? null : buffer.subarray(0, length);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** The submit tool's refusal: every finding, then what to do. */
export function sourceAuditReply(findings: readonly string[]): string {
  const shown = findings.slice(0, shownFindings);
  return [
    'rejected',
    'files: the final check runs this source audit on every Lean file before it builds anything, and these files fail it (check-lean.sh does not run it). The approved main file must also keep the approved text (approvedMain) apart from its added imports, helpers before the main theorem, and the proof in place of its sorry:',
    ...shown.map((finding) => '  ' + finding),
    ...(findings.length > shown.length ? ['  … ' + (findings.length - shown.length) + ' more files not shown.'] : []),
    'Fix every listed file, check it again with check-lean.sh, and submit again.',
  ].join('\n');
}
