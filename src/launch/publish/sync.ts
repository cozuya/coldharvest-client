import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  githubPublicationRepoSchema,
  githubPublicationRepositoryIdSchema,
  idSchema,
  researchContractRevision,
} from '@coldharvest/contracts/go-v2';
import { z } from 'zod';
import { syncDirectory } from '../../persistence/atomic-file.ts';
import { acquirePathLock } from '../../persistence/path-lock.ts';
import { privateDirectory, readPrivateBytes, writeExclusive } from '../../providers/storage.ts';
import type { NoveltyIndexEntry } from '../novelty-index.ts';
import { publishUnavailable } from './evidence.ts';
import { launchMutation, LaunchServiceError, type LaunchResponse, type LaunchService } from '../service.ts';

const githubPrefix = 'https://github.com/';
const metadataLimit = 256 * 1024;
const metadataSchema = z.object({
  id: githubPublicationRepositoryIdSchema,
  full_name: z.string().min(1),
  private: z.boolean(),
  visibility: z.enum(['public', 'private', 'internal']),
});
const cursor = z.strictObject({ attemptId: idSchema, githubRepositoryId: githubPublicationRepositoryIdSchema });
type Cursor = z.infer<typeof cursor>;
type PublicRecord = LaunchResponse<'listAttemptPublications'>['publications'][number];
const progressSchema = z.strictObject({ next: cursor.nullable(), retry: z.array(cursor).default([]) });
type SyncProgress = z.infer<typeof progressSchema>;
const emptyProgress = (): SyncProgress => ({ next: null, retry: [] });
const cursorKey = ({ attemptId, githubRepositoryId }: Cursor) => attemptId + ':' + githubRepositoryId;

export function publicationSyncCursor(file: string) {
  const directory = path.dirname(file);
  const name = path.basename(file);
  const staged = name + '.stage';
  const maxBytes = 1024 * 1024;
  const state = async () => {
    const bytes = await readPrivateBytes(directory, name, maxBytes).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!bytes) return { value: emptyProgress(), malformed: false };
    try {
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      return { value: progressSchema.parse(value), malformed: false };
    } catch {
      return { value: emptyProgress(), malformed: true };
    }
  };
  return {
    async read() {
      return (await state()).value;
    },
    async update(change: (value: SyncProgress) => void) {
      await privateDirectory(directory, true);
      const release = await acquirePathLock(directory, file);
      try {
        const { value, malformed } = await state();
        change(value);
        const bytes = JSON.stringify(progressSchema.parse(value));
        if (Buffer.byteLength(bytes) > maxBytes) throw new Error('Publication sync progress is too large.');
        // The path lock settles dead writers. An interrupted staging file never replaces a complete cursor.
        await fs.rm(path.join(directory, staged), { force: true });
        await writeExclusive(directory, staged, bytes);
        if (malformed) await fs.rename(file, file + '.invalid-' + randomUUID());
        await fs.rename(path.join(directory, staged), file);
        await syncDirectory(directory);
      } finally {
        await release();
      }
    },
  };
}

class PublicationLookupRateLimit extends Error {}

async function isPublicRepository(
  repo: string,
  githubRepositoryId: number,
  signal: AbortSignal,
  fetcher: typeof fetch
) {
  const name = githubPublicationRepoSchema.parse(repo).slice(githubPrefix.length).toLowerCase();
  const response = await fetcher('https://api.github.com/repos/' + name, {
    credentials: 'omit',
    redirect: 'manual',
    headers: { accept: 'application/vnd.github+json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))
    )
      throw new PublicationLookupRateLimit('GitHub rate limited the public visibility check.');
    if (response.status === 404 || (response.status >= 300 && response.status < 400)) return false;
    throw new Error('GitHub could not confirm publication visibility.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > metadataLimit) throw new Error('GitHub publication metadata exceeded its size bound.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const metadata = metadataSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  return (
    !metadata.private &&
    metadata.visibility === 'public' &&
    metadata.full_name.toLowerCase() === name &&
    metadata.id === githubRepositoryId
  );
}

async function knownPublications(
  service: Pick<LaunchService, 'call'>,
  attemptId: string,
  receipt: string,
  signal: AbortSignal
) {
  const known = new Map<number, PublicRecord>();
  let after: string | null = null;
  do {
    const page: LaunchResponse<'listAttemptPublications'> = await service.call(
      'listAttemptPublications',
      { attemptId },
      undefined,
      receipt,
      signal,
      after ? { after } : {}
    );
    for (const item of page.publications) {
      if (item.attemptId !== attemptId || known.has(item.githubRepositoryId))
        throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptPublications');
      known.set(item.githubRepositoryId, item);
    }
    if (page.next && (page.next === after || page.next !== page.publications.at(-1)?.id))
      throw new LaunchServiceError('INVALID_RESPONSE', null, 'listAttemptPublications');
    after = page.next;
  } while (after);
  return known;
}

export async function syncPublications(
  entries: readonly NoveltyIndexEntry[],
  service: Pick<LaunchService, 'call'>,
  receipt: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
  resume: SyncProgress | null = null
) {
  let recorded = 0;
  let conflicts = 0;
  // C7: repositories the service declined to record, said by `sync` rather than skipped in silence. `unconfirmed`:
  // the service could not confirm the publication: its own GitHub check does not see the repository as public (yet),
  // or the attempt is no longer visible to it.
  // `ineligible`: the result or checks no longer qualify for a public publication.
  const unconfirmed: string[] = [];
  const ineligible: string[] = [];
  // #179 (owner decision): repositories the service will not record because this account may not publish.
  const declined: string[] = [];
  const candidates = entries.flatMap((attempt) =>
    (attempt.published ?? []).map((item) => {
      const position = { attemptId: attempt.attemptId, githubRepositoryId: item.githubRepositoryId };
      return { attempt, item, position, key: cursorKey(position) };
    })
  );
  const byKey = new Map(candidates.map((candidate) => [candidate.key, candidate]));
  const first = resume?.next
    ? Math.max(
        0,
        candidates.findIndex(({ key }) => key === cursorKey(resume.next!))
      )
    : 0;
  const retry = new Map((resume?.retry ?? []).map((position) => [cursorKey(position), position]));
  for (const key of retry.keys()) if (!byKey.has(key)) retry.delete(key);
  // Give one failed receipt a fresh quota, then continue the sweep. A persistent failure
  // must neither consume the entire retry quota nor prevent rechecking earlier private repos.
  const preferred = byKey.get(retry.keys().next().value ?? '');
  const suffix = candidates.slice(first);
  const pending = preferred ? [preferred, ...suffix.filter((candidate) => candidate !== preferred)] : suffix;
  const result = (next: Cursor | null) => ({
    recorded,
    conflicts,
    unconfirmed,
    ineligible,
    ...(declined.length && { declined }),
    incomplete: next !== null || retry.size > 0,
    progress: { next, retry: [...retry.values()] },
  });
  const knownByAttempt = new Map<string, Map<number, PublicRecord> | 'missing' | 'unavailable'>();
  for (const candidate of pending) {
    signal.throwIfAborted();
    const { attempt, item, position, key } = candidate;
    const { attemptId, githubRepositoryId } = position;
    retry.delete(key);
    let known = knownByAttempt.get(attemptId);
    if (!known) {
      known = await knownPublications(service, attemptId, receipt, signal).catch((error: unknown) => {
        signal.throwIfAborted();
        return error instanceof LaunchServiceError && error.code === 'NOT_FOUND' ? 'missing' : 'unavailable';
      });
      knownByAttempt.set(attemptId, known);
    }
    if (known === 'missing') continue;
    if (known === 'unavailable') {
      retry.set(key, position);
      continue;
    }
    const verification = attempt.verified?.find(({ id, status }) => id === item.verifyCheckId && status === 'passed');
    const novelty = attempt.noveltyCheck.find(({ id }) => id === item.noveltyCheckId);
    const matches = (value: PublicRecord) =>
      value.attemptId === attemptId &&
      value.resultRevisionId === verification?.resultRevisionId &&
      value.verifyCheckId === item.verifyCheckId &&
      value.noveltyCheckId === item.noveltyCheckId &&
      value.githubRepositoryId === githubRepositoryId &&
      value.repo === item.repo.toLowerCase();
    const conflict = () => {
      conflicts++;
      retry.set(key, position);
    };
    const existing = known.get(githubRepositoryId);
    if (existing) {
      if (!matches(existing)) conflict();
      continue;
    }
    if (!verification || !novelty || novelty.resultRevisionId !== verification.resultRevisionId) continue;

    try {
      if (!(await isPublicRepository(item.repo, githubRepositoryId, signal, fetcher))) continue;
      const response = await service.call(
        'recordPublicPublication',
        { attemptId },
        {
          ...launchMutation(randomUUID()),
          contractRevision: researchContractRevision,
          resultRevisionId: verification.resultRevisionId,
          verifyCheckId: item.verifyCheckId,
          noveltyCheckId: item.noveltyCheckId,
          githubRepositoryId,
          repo: item.repo,
          // go-v2.53 (#162): the publish's time as measured when it ran (a receipt from before then has none).
          ...(item.elapsedMs !== undefined && { elapsedMs: item.elapsedMs }),
        },
        receipt,
        signal
      );
      if (!matches(response.publication)) conflict();
      else if (!response.replayed) recorded++;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PublicationLookupRateLimit) {
        // The prioritized retry may be outside the active suffix. Keep the suffix intact.
        if (candidate === preferred) {
          retry.set(key, position);
          return result(suffix[0]?.position ?? null);
        }
        return result(position);
      }
      if (error instanceof LaunchServiceError) {
        // The server may have hidden the attempt or rejected the current eligibility during recording.
        if (error.code === 'NOT_FOUND' || error.code === 'REVISION_CONFLICT') {
          (error.code === 'NOT_FOUND' ? unconfirmed : ineligible).push(item.repo);
          continue;
        }
        // #179 (owner decision): an account that may no longer publish has a new repository declined, not retried.
        if (publishUnavailable(error)) {
          declined.push(item.repo);
          continue;
        }
        if (error.code === 'IDEMPOTENCY_CONFLICT') {
          conflict();
          continue;
        }
      }
      retry.set(key, position);
    }
  }
  return result(null);
}
