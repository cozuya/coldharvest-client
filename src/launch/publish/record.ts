import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  githubPublicationRepoSchema,
  githubPublicationRepositoryIdSchema,
  idSchema,
} from '@coldharvest/contracts/go-v2';
import { publishImmutable, settlePublishedFile, syncDirectory } from '../../persistence/atomic-file.ts';
import { publicationPoserMaxLength } from './poser.ts';
import { privateDirectory, readPrivate } from '../../providers/storage.ts';

export const publicationRecordSchema = z.strictObject({
  repo: githubPublicationRepoSchema,
  createdAt: z.iso.datetime(),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  visibilityAtCreation: z.literal('private'),
  githubRepositoryId: githubPublicationRepositoryIdSchema,
  verifyCheckId: idSchema,
  noveltyCheckId: idSchema,
  email: z
    .strictObject({
      to: z.array(z.strictObject({ name: z.string().min(1), email: z.string().nullable() })).readonly(),
      subject: z.string().min(1),
      body: z.string().min(1),
      addressGuide: z.enum(['kourovka', 'proposer']).optional(),
    })
    .nullable(),
  ownerProvidedPoser: z
    .strictObject({
      targetVersionId: idSchema,
      name: z.string().min(1).max(publicationPoserMaxLength),
    })
    .optional(),
  provider: z.enum(['openai', 'anthropic']),
  model: z.string().min(1),
  spendUsd: z.number().nonnegative().nullable(),
  /**
   * go-v2.53 (#162): the publish's time as its command measured it, up to the repository's contents being final. It is
   * written with the recovery draft, so a recovered receipt carries the same value, and sent when the public repository
   * is recorded. Earlier receipts have none.
   */
  elapsedMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

export class PublicationHandoffError extends Error {}

export type PublicationRecord = z.infer<typeof publicationRecordSchema>;
export const publicationOrder = (left: PublicationRecord, right: PublicationRecord) =>
  Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.githubRepositoryId - right.githubRepositoryId;

// Only active journals authorize recovery side effects. Persist retirement before
// deleting any receipt, so an interrupted cleanup can only resume deleting files.
export const retiredJournalName = /^publication-git-[A-Za-z0-9]+\.completed$/u;

export async function removeRetiredJournal(directory: string) {
  await syncDirectory(path.dirname(directory));
  await fs.rm(directory, { recursive: true, force: true });
}

export async function retirePublicationJournal(directory: string): Promise<string | null> {
  const retired = directory + '.completed';
  try {
    await fs.rename(directory, retired);
  } catch {
    return 'Could not retire temporary Git files at ' + directory;
  }
  try {
    await removeRetiredJournal(retired);
    return null;
  } catch {
    return 'Could not remove temporary Git files at ' + retired;
  }
}

const privateReceipt = z.strictObject({
  participantId: idSchema,
  attemptId: idSchema,
  publication: publicationRecordSchema,
});
const receiptName = ({ participantId, attemptId, publication }: z.infer<typeof privateReceipt>) =>
  participantId + '.' + attemptId + '.' + publication.githubRepositoryId + '.json';

export async function retainPublication(
  root: string,
  participantId: string,
  attemptId: string,
  publication: PublicationRecord
) {
  const directory = path.join(root, 'publication-receipts');
  const receipt = privateReceipt.parse({ participantId, attemptId, publication });
  await privateDirectory(directory, true);
  await publishImmutable(directory, receiptName(receipt), Buffer.from(JSON.stringify(receipt) + '\n'));
  // Recovery may acknowledge the push without an index write. Flush the directory entries too.
  await syncDirectory(root);
  await syncDirectory(path.dirname(root));
}

export async function retainedPublications(
  root: string,
  participantId: string,
  signal: AbortSignal,
  repositoryId?: number
) {
  const directory = path.join(root, 'publication-receipts');
  const receipts = new Map<string, PublicationRecord[]>();
  const unreadable = new Set<string | null>();
  try {
    await privateDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { receipts, unreadable };
    throw error;
  }
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    signal.throwIfAborted();
    if (!item.name.startsWith(participantId + '.') || !item.name.endsWith('.json')) continue;
    const suffix = /\.(\d+)\.json$/u.exec(item.name);
    if (repositoryId !== undefined && suffix && Number(suffix[1]) !== repositoryId) continue;
    const attempt = idSchema.safeParse(item.name.split('.')[1]);
    try {
      if (!item.isFile()) throw new Error('A private publication receipt has an unsafe path.');
      await settlePublishedFile(directory, item.name);
      const receipt = privateReceipt.parse(JSON.parse(await readPrivate(directory, item.name)));
      if (receipt.participantId !== participantId || receiptName(receipt) !== item.name)
        throw new Error('A private publication receipt does not match its stored identity.');
      const history = receipts.get(receipt.attemptId) ?? [];
      history.push(receipt.publication);
      receipts.set(receipt.attemptId, history);
    } catch {
      signal.throwIfAborted();
      unreadable.add(attempt.success ? attempt.data : null);
    }
  }
  return { receipts, unreadable };
}
