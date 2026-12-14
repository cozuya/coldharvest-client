import { createHash } from 'node:crypto';
import path from 'node:path';
import { readPrivateBytes } from '../../providers/storage.ts';
import type { PublicationSourceSnapshot } from './package.ts';

export const publicationExcerptBytes = 32 * 1024;
const total = 96 * 1024;
export async function publicationSourceExcerpts(snapshot: PublicationSourceSnapshot, signal: AbortSignal) {
  const included: { path: string; text: string }[] = [];
  const omitted: { path: string; reason: 'size' | 'non_text' }[] = [];
  let remaining = total;
  for (const file of snapshot.files) {
    signal.throwIfAborted();
    const name = file.path;
    if (name === 'Verification.lean' || name.startsWith('evidence/') || !name.endsWith('.lean')) continue;
    if (file.byteLength > publicationExcerptBytes || file.byteLength > remaining) {
      omitted.push({ path: name, reason: 'size' });
      continue;
    }
    const filePath = path.join(snapshot.root, name);
    const bytes = await readPrivateBytes(path.dirname(filePath), path.basename(filePath), file.byteLength);
    if (bytes.byteLength !== file.byteLength || createHash('sha256').update(bytes).digest('hex') !== file.sha256)
      throw new Error('A staged publication excerpt differs from its recorded bytes.');
    try {
      const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) omitted.push({ path: name, reason: 'non_text' });
      else {
        included.push({ path: name, text });
        remaining -= file.byteLength;
      }
    } catch {
      omitted.push({ path: name, reason: 'non_text' });
    }
  }
  return { included, omitted };
}
