import { publicationDraftHintSelector, verificationPrefixMatches } from '../verification-selector.ts';
import { deliverPublicationHandoff, noPublicationOutreach } from './handoff.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalTransportJson, idSchema } from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { privateDirectory, readPrivate } from '../../providers/storage.ts';
import { publishImmutable, settlePublishedFile } from '../../persistence/atomic-file.ts';
import { acquirePathLock, PathLockBusy } from '../../persistence/path-lock.ts';
import type { LocalUi } from '../../ui/local.ts';
import type { NoveltyIndex } from '../novelty-index.ts';
import { pendingTopicMessage, PublicationTopicConflict, publicationTopics } from './metadata.ts';
import {
  removeRetiredJournal,
  retiredJournalName,
  retirePublicationJournal,
  PublicationHandoffError,
  publicationRecordSchema,
  type PublicationRecord,
} from './record.ts';
import type { PublicationGitHub } from './github.ts';

const intentSchema = publicationRecordSchema.pick({ repo: true, commit: true, visibilityAtCreation: true });
const pushedSchema = intentSchema.extend({
  createdAt: publicationRecordSchema.shape.createdAt,
  githubRepositoryId: publicationRecordSchema.shape.githubRepositoryId,
});
const topicReceiptSchema = z.strictObject({ push: pushedSchema, topics: publicationTopics });
const draftSchema = z.strictObject({
  topics: publicationTopics.optional(),
  attemptId: idSchema,
  publication: publicationRecordSchema.omit({ commit: true, createdAt: true, githubRepositoryId: true }),
});

const journalName = /^publication-git-[A-Za-z0-9]+$/u;
const journalAttempt = z.object({ attemptId: idSchema });
const journalIdentity = journalAttempt.extend({ publication: z.object({ repo: intentSchema.shape.repo }) });

async function readReceipt<T>(directory: string, name: string, schema: z.ZodType<T>) {
  try {
    await settlePublishedFile(directory, name);
    return schema.parse(JSON.parse(await readPrivate(directory, name)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// A successful topic update is independent of delivering the local email. Bind its
// acknowledgement to this push and the requested set before relinquishing the journal.
export async function settlePublicationTopics(
  directory: string,
  push: z.infer<typeof pushedSchema>,
  topics: string[],
  apply?: () => Promise<void>
) {
  const name = 'publication-topics.json';
  const { repo, commit, createdAt, githubRepositoryId, visibilityAtCreation } = push;
  const marker = { push: { repo, commit, createdAt, githubRepositoryId, visibilityAtCreation }, topics };
  const localError = () =>
    new PublicationHandoffError('Reconcile the topic receipt in ' + directory + ' before retrying publication.');
  const stored = await readReceipt(directory, name, topicReceiptSchema).catch(() => {
    throw localError();
  });
  if (stored) {
    if (canonicalTransportJson(stored) !== canonicalTransportJson(marker)) throw localError();
    return true;
  }
  if (!apply) return false;
  await apply();
  await publishImmutable(directory, name, Buffer.from(canonicalTransportJson(marker) + '\n')).catch(() => {
    throw localError();
  });
  return true;
}

export async function acquirePublicationRecoveryLock(root: string) {
  await privateDirectory(root);
  return acquirePathLock(root, path.join(root, 'publication-transaction')).catch((error) => {
    if (error instanceof PathLockBusy) return null;
    throw error;
  });
}

// Offline handoff needs the topic marker’s push identity, independently of the
// requested topic list. Topic delivery validates the full acknowledgement separately.
async function readTopicPush(directory: string) {
  const record = await readReceipt(
    directory,
    'publication-topics.json',
    topicReceiptSchema.pick({ push: true }).strip()
  ).catch(() => {
    throw new PublicationHandoffError('Reconcile the topic receipt in ' + directory + ' before retrying publication.');
  });
  return record?.push;
}

async function readPushEvidence(
  directory: string,
  intent: z.infer<typeof intentSchema>,
  independentlyConfirmed: () => Promise<PublicationRecord | undefined>
) {
  const pushed = await readReceipt(directory, 'publication-receipt.json', pushedSchema);
  let created = await readReceipt(directory, 'publication-created.json', pushedSchema);
  const indexed = await readReceipt(directory, 'publication-indexed.json', pushedSchema);
  if (!created) {
    const retained = await independentlyConfirmed();
    if (retained) created = pushedSchema.strip().parse(retained);
  }
  const topicPush = await readTopicPush(directory);
  if (topicPush && (!created || !isDeepStrictEqual(topicPush, created)))
    throw new PublicationHandoffError('The topic receipt names a different push. Reconcile the recovery folder.');
  if (
    (created && (created.repo !== intent.repo || created.commit !== intent.commit)) ||
    [pushed, indexed].some(
      (receipt) => receipt && (!created || canonicalTransportJson(receipt) !== canonicalTransportJson(created))
    )
  )
    throw new PublicationHandoffError(
      'The saved publication recovery receipts disagree. Reconcile the recovery folder.'
    );
  return { created, pushed, indexed };
}

// Cleanup of an older journal may have removed any subset of its files. Match
// every surviving identity against an independent account/attempt receipt. A
// missing identity or a disagreement cannot establish which push it represents.
async function retainedJournalPush(
  directory: string,
  attemptId: string | null,
  signal: AbortSignal,
  history: unknown,
  index?: Partial<Pick<NoveltyIndex, 'readPublicationHandoff' | 'read'>>
) {
  if (!index?.readPublicationHandoff) return;
  const markers = [
    await readReceipt(directory, 'publication-created.json', pushedSchema),
    await readReceipt(directory, 'publication-receipt.json', pushedSchema),
    await readReceipt(directory, 'publication-indexed.json', pushedSchema),
    await readTopicPush(directory),
  ].filter((marker) => marker != null);
  const marker = markers[0];
  if (!marker || markers.some((other) => canonicalTransportJson(other) !== canonicalTransportJson(marker))) return;
  const { publication } = await index.readPublicationHandoff(
    history === null ? null : attemptId,
    signal,
    [],
    marker.githubRepositoryId
  );
  if (
    !publication ||
    canonicalTransportJson(pushedSchema.strip().parse(publication)) !== canonicalTransportJson(marker)
  )
    return;
  const intent = await readReceipt(directory, 'publication-intent.json', intentSchema);
  if (intent && canonicalTransportJson(intent) !== canonicalTransportJson(intentSchema.strip().parse(publication)))
    return;
  if (history !== null) {
    const draft = draftSchema.pick({ attemptId: true, publication: true }).strip().parse(history);
    if (
      draft.attemptId !== attemptId ||
      draft.publication.repo !== marker.repo ||
      !isDeepStrictEqual({ ...draft.publication, ...marker }, publication)
    )
      return;
  }
  return publication;
}

/** Hold the recovery lock across the index and journal reads: retiring a journal
 * must not hide its identity between the two inventories. No server lookup. */
export async function publicationDraftPrefixMatches(
  root: string,
  index: Pick<NoveltyIndex, 'publicationAttemptIds' | 'readPublicationHandoff'>,
  prefix: string,
  signal: AbortSignal
) {
  const release = await acquirePublicationRecoveryLock(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const uncertain = () =>
    new PublicationHandoffError(
      'Publication recovery identities are incomplete or busy. Reconcile recovery or use a full attempt ID.'
    );
  if (release === null) throw uncertain();
  try {
    const ids = new Set(await index.publicationAttemptIds(signal));
    if (release)
      try {
        for (const item of await fs.readdir(root, { withFileTypes: true })) {
          signal.throwIfAborted();
          if (!journalName.test(item.name)) continue;
          const directory = path.join(root, item.name);
          await privateDirectory(directory);
          const history = await readReceipt(directory, 'publication-history.json', journalAttempt);
          if (history !== null) {
            ids.add(history.attemptId);
          } else if (
            (await fs.readdir(directory)).some((name) =>
              /^publication-(?:created|receipt|indexed|topics|intent)\.json$/u.test(name)
            )
          ) {
            // An orphaned marker has no attempt ID; only matching a durable
            // account-level receipt proves that the index inventory covered it.
            if (!(await retainedJournalPush(directory, null, signal, null, index))) throw uncertain();
          }
        }
      } catch {
        signal.throwIfAborted();
        throw uncertain();
      }
    return verificationPrefixMatches(
      [...ids].map((attemptId) => ({ attemptId })),
      prefix
    );
  } finally {
    await release?.();
  }
}

// A crash can leave the push receipt in the transaction directory before the first
// index write. Only already-confirmed pushes can supply an offline email.
export async function journalPublicationHandoffs(
  root: string,
  attemptId: string,
  signal: AbortSignal,
  index?: Pick<NoveltyIndex, 'readPublicationHandoff'>
) {
  const receipts: PublicationRecord[] = [];
  const unconfirmed: PublicationRecord[] = [];
  let incomplete = false;
  let release;
  try {
    release = await acquirePublicationRecoveryLock(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { receipts, incomplete };
    throw error;
  }
  if (!release) return { receipts, incomplete: true };
  try {
    for (const item of await fs.readdir(root, { withFileTypes: true })) {
      signal.throwIfAborted();
      // Every active journal name can affect ordering. Validate the entry with
      // privateDirectory before reading it, including entries restored in an unusable form.
      if (!journalName.test(item.name)) continue;
      const directory = path.join(root, item.name);
      let history: unknown;
      try {
        await privateDirectory(directory);
        history = await readReceipt(directory, 'publication-history.json', z.unknown());
      } catch {
        signal.throwIfAborted();
        incomplete = true;
        continue;
      }
      // Empty workspaces precede creation. A surviving intent or push marker
      // with missing history could instead belong to a newer publication.
      const hasMarkers = async () =>
        (await fs.readdir(directory)).some((name) =>
          /^publication-(?:created|receipt|indexed|topics|intent)\.json$/u.test(name)
        );
      if (history === null) {
        if (await hasMarkers()) {
          try {
            if (!(await retainedJournalPush(directory, attemptId, signal, history, index))) incomplete = true;
          } catch {
            signal.throwIfAborted();
            incomplete = true;
          }
        }
        continue;
      }
      const identity = journalIdentity.safeParse(history);
      if (!identity.success) {
        incomplete = true;
        continue;
      }
      if (identity.data.attemptId !== attemptId) continue;
      try {
        const intent = await readReceipt(directory, 'publication-intent.json', intentSchema);
        if (!intent) {
          if ((await hasMarkers()) && !(await retainedJournalPush(directory, attemptId, signal, history, index)))
            incomplete = true;
          continue;
        }
        const { created, pushed, indexed } = await readPushEvidence(directory, intent, () =>
          retainedJournalPush(directory, attemptId, signal, history, index)
        );
        const confirmed = pushed ?? indexed;
        if (!created) {
          incomplete = true;
          continue;
        }
        const draft = draftSchema.pick({ publication: true }).strip().safeParse(history);
        if (!draft.success || draft.data.publication.repo !== intent.repo)
          throw new PublicationHandoffError(
            'The saved publication history is inconsistent. Reconcile the recovery folder.'
          );
        const publication = publicationRecordSchema.parse({ ...draft.data.publication, ...created });
        if (confirmed) receipts.push(publication);
        else unconfirmed.push(publication);
      } catch {
        signal.throwIfAborted();
        throw new PublicationHandoffError(
          'Reconcile the saved publication receipts in ' + directory + ' before reopening the draft.'
        );
      }
    }
    return { receipts, incomplete, ...(unconfirmed.length > 0 && { unconfirmed }) };
  } finally {
    await release();
  }
}

export async function syncPublicationRecovery(
  root: string,
  index: Pick<NoveltyIndex, 'recordPublication'> & Partial<Pick<NoveltyIndex, 'readPublicationHandoff' | 'read'>>,
  signal: AbortSignal,
  ui: Pick<LocalUi, 'line'>,
  deferDraftHint?: (attemptId: string) => void
) {
  const release = await acquirePublicationRecoveryLock(root).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!release) return { recovered: 0, incomplete: false, blockedAttempts: new Set<string>() };
  try {
    return await recoverConfirmedPublications(
      root,
      index,
      signal,
      { line: ui.line.bind(ui) },
      undefined,
      undefined,
      deferDraftHint
    );
  } finally {
    await release();
  }
}

/** A settled push can finish its local write without contacting GitHub again. */
export async function recoverConfirmedPublications(
  root: string,
  index: Pick<NoveltyIndex, 'recordPublication'> & Partial<Pick<NoveltyIndex, 'readPublicationHandoff' | 'read'>>,
  signal: AbortSignal,
  ui: Pick<LocalUi, 'line'>,
  connectGitHub?: () => Promise<
    Pick<PublicationGitHub, 'confirmPushed'> & Partial<Pick<PublicationGitHub, 'confirmTopics'>>
  >,
  handoff?: (attemptId: string, publication: PublicationRecord) => Promise<void>,
  deferDraftHint?: (attemptId: string) => void
) {
  const blockedAttempts = new Set<string>();
  try {
    await privateDirectory(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { recovered: 0, incomplete: false, blockedAttempts };
    throw error;
  }
  let recovered = 0;
  let localFailure = false;
  let incomplete = false;
  for (const item of await fs.readdir(root, { withFileTypes: true })) {
    signal.throwIfAborted();
    const directory = path.join(root, item.name);
    if (retiredJournalName.test(item.name)) {
      if (!item.isDirectory()) continue;
      try {
        await privateDirectory(directory);
        await removeRetiredJournal(directory);
      } catch {
        await ui.line('Could not remove temporary Git files at ' + directory + '.');
      }
      continue;
    }
    if (!journalName.test(item.name)) continue;
    let pendingAttempt: string | undefined;
    try {
      if (!item.isDirectory()) throw new PublicationHandoffError('Reconcile the unreadable publication journal entry.');
      await privateDirectory(directory);
      const history = await readReceipt(directory, 'publication-history.json', z.unknown());
      // Preserve the known attempt even when a later receipt is malformed or names another repo.
      const attempt = journalAttempt.safeParse(history);
      if (attempt.success) pendingAttempt = attempt.data.attemptId;
      const savedIntent = await readReceipt(directory, 'publication-intent.json', intentSchema);
      // Older cleanup could remove history before the immutable push markers. An
      // independent account receipt confirms these remnants, even without an attempt ID.
      // Keep them on disk: the original topic request might no longer be recoverable.
      if (history === null && (await retainedJournalPush(directory, null, signal, history, index))) continue;
      const identity = journalIdentity.safeParse(history);
      let restored: PublicationRecord | undefined;
      if (!savedIntent) {
        const markers = await fs.readdir(directory);
        if (!markers.some((name) => /^publication-(?:created|indexed|receipt|topics)\.json$/u.test(name))) continue;
        if (identity.success)
          restored = await retainedJournalPush(directory, identity.data.attemptId, signal, history, index);
        if (!restored)
          throw new PublicationHandoffError('Reconcile the remaining publication receipts in ' + directory + '.');
      }
      const intent = savedIntent ?? intentSchema.strip().parse(restored);
      if (identity.success && identity.data.publication.repo !== intent.repo)
        throw new PublicationHandoffError(
          'The saved intent and publication history name different repositories. Reconcile ' + directory + '.'
        );
      const draft = history === null ? null : draftSchema.parse(history);
      const { pushed, created, indexed } = await readPushEvidence(
        directory,
        intent,
        async () =>
          restored ??
          (draft && (await retainedJournalPush(directory, draft.attemptId, signal, history, index))) ??
          undefined
      );
      if (!created) {
        if (connectGitHub && pendingAttempt) {
          blockedAttempts.add(pendingAttempt);
          incomplete = true;
        }
        await ui.line(
          'GitHub creation was unconfirmed for ' +
            intent.repo +
            '. Inspect the repository and the saved commit in ' +
            directory +
            '. Move the recovery folder after you reconcile the outcome.'
        );
        continue;
      }
      if (!draft || created.repo !== draft.publication.repo)
        throw new Error('Publication recovery receipts do not agree.');
      const publication = publicationRecordSchema.parse({ ...draft.publication, ...created });
      const retained =
        restored ??
        (!indexed && !pushed && index.readPublicationHandoff
          ? (await index.readPublicationHandoff(draft.attemptId, signal, [], created.githubRepositoryId)).publication
          : undefined);
      if (retained && JSON.stringify(retained) !== JSON.stringify(publication))
        throw new PublicationHandoffError('The local push receipt disagrees with the publication journal.');
      if (!indexed && !pushed && !retained && !connectGitHub) {
        incomplete = true;
        await ui.line(
          'Run coldharvest publish to check the saved GitHub push. Cancel the attempt picker after recovery.'
        );
        continue;
      }
      if (!indexed && !pushed && !retained && !(await (await connectGitHub?.())?.confirmPushed?.(created))) {
        incomplete = true;
        blockedAttempts.add(draft.attemptId);
        await ui.line(
          'The private repository was created. Its push is still unconfirmed. Recovery files are at ' +
            directory +
            '. Move the recovery folder after you reconcile the outcome.'
        );
        continue;
      }
      // The marker records a previous write. Reconfirm the complete, independently
      // retained receipt before handing off, changing topics or removing this journal.
      if (!indexed || handoff || connectGitHub)
        await index.recordPublication(draft.attemptId, publication, signal, 'recovery');
      const hintSelector = async () => {
        const entries = (await index.read?.(true).catch(() => null)) ?? [];
        const entry = entries.find(({ attemptId }) => attemptId === draft.attemptId);
        return entry ? publicationDraftHintSelector(entry, entries) : draft.attemptId;
      };
      if (!indexed) {
        await publishImmutable(
          directory,
          'publication-indexed.json',
          Buffer.from(canonicalTransportJson(created) + '\n')
        );
        recovered++;
        await ui.line('Recovered the confirmed publication at ' + created.repo + '.');
        if (!handoff) {
          if (!publication.email) await ui.line(noPublicationOutreach);
          else if (deferDraftHint) deferDraftHint(draft.attemptId);
          else await ui.line('Open the email draft with coldharvest publish draft ' + (await hintSelector()) + '.');
        }
      }
      const delivered =
        handoff &&
        (await deliverPublicationHandoff(
          draft.attemptId,
          directory,
          ui,
          signal,
          () => handoff(draft.attemptId, publication),
          hintSelector
        ));
      if (handoff && !delivered) {
        incomplete = true;
        localFailure = true;
        blockedAttempts.add(draft.attemptId);
      }
      const topics = draft.topics;
      if (topics) {
        try {
          // A partially removed journal might have lost an earlier acknowledgement.
          // Deliver its confirmed email, but do not overwrite later repository edits.
          const complete = await settlePublicationTopics(
            directory,
            created,
            topics,
            connectGitHub && savedIntent
              ? async () => {
                  const github = await connectGitHub();
                  if (!github.confirmTopics) throw new Error('Could not check the publication topics.');
                  await github.confirmTopics(created, topics, signal);
                }
              : undefined
          );
          if (!complete) {
            if (!savedIntent)
              throw new PublicationHandoffError('Reconcile the incomplete topic acknowledgement in ' + directory + '.');
            incomplete = true;
            await ui.line('GitHub topics are pending for ' + created.repo + '. Run coldharvest publish to finish.');
            continue;
          }
        } catch (error) {
          signal.throwIfAborted();
          incomplete = true;
          blockedAttempts.add(draft.attemptId);
          if (error instanceof PublicationHandoffError || error instanceof PublicationTopicConflict)
            localFailure = true;
          await ui.line(pendingTopicMessage(error, created.repo, directory));
          continue;
        }
      }
      pendingAttempt = undefined;
      if (delivered) {
        const warning = await retirePublicationJournal(directory);
        if (warning) await ui.line(warning);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      incomplete = true;
      if (pendingAttempt) blockedAttempts.add(pendingAttempt);
      if (error instanceof PublicationHandoffError) localFailure = true;
      await ui.line(
        error instanceof PublicationHandoffError
          ? error.message + ' Recovery files are at ' + directory + '.'
          : 'Could not reconcile publication recovery files at ' + directory + '.'
      );
    }
  }
  return { recovered, incomplete, blockedAttempts, ...(localFailure && { localFailure }) };
}
