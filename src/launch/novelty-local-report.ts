import path from 'node:path';
import { type NoveltyCheck, type NoveltyDelivery } from '@coldharvest/contracts/go-v2';
import { digest, readPrivate } from '../providers/storage.ts';
import { localNoveltyNoteSchema, type LocalNoveltyNote } from './novelty-repair.ts';
import { noveltyMarkdown } from './novelty-report.ts';

// Each check has one immutable report per provider. Cost can be remeasured during recovery.
export function localNoteName(delivery: NoveltyDelivery) {
  return (
    'novelty-note-' + digest(JSON.stringify([delivery.provider, delivery.failure, delivery.output?.summary])) + '.json'
  );
}

export async function localNoveltyMarkdown(checks: readonly NoveltyCheck[], root?: string) {
  const notes = new Map<string, LocalNoveltyNote>();
  if (root)
    for (const check of checks)
      for (const { delivery } of check.providers) {
        const note = await readPrivate(path.join(root, check.id), localNoteName(delivery), 128 * 1024).catch(
          (error) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
          }
        );
        if (note !== null)
          notes.set(check.id + '/' + delivery.provider, localNoveltyNoteSchema.parse(JSON.parse(note)));
      }
  return { text: noveltyMarkdown(checks, notes), withNotes: notes.size > 0 };
}
