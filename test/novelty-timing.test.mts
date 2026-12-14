// go-v2.53 (#162): a novelty check's time is measured once, kept with the pending check, and every finish of that
// check sends the same value; a check without a measured time sends none.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixtureId, profileFixture } from '@coldharvest/contracts/go-v2/fixtures';
import { lockPendingNovelty, noveltyFinishBody, type PendingNovelty } from '../src/launch/novelty-pending.ts';

test('a novelty check’s measured time is kept once and sent with every finish of that check', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ch-novelty-timing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const attemptId = fixtureId(50);
  const check: PendingNovelty = {
    id: fixtureId(51),
    attemptId,
    inputSha256: 'a'.repeat(64),
    resultRevisionId: fixtureId(52),
    target: 'CH-40',
    lanes: [{ outputRole: 'novelty_check', profile: profileFixture('novelty'), instructions: 'Check novelty.' }],
    finishKey: fixtureId(53),
    cancelKey: null,
    deliveries: [],
    executions: [{ id: fixtureId(54), provider: 'openai' }],
  } as PendingNovelty;
  // Before it is measured (a check finished by a later command after an interruption) no time is sent.
  assert.deepEqual(Object.keys(noveltyFinishBody(check)).includes('elapsedMs'), false);
  const options = { root, service: {} as never, receipt: 'r'.repeat(43) };
  const kept = await lockPendingNovelty(options, attemptId, async (journal) => {
    await journal.keep(check);
    const timed = await journal.timed(check, 81_234.6);
    assert.equal(timed.elapsedMs, 81_235);
    // A second measurement does not replace the first: a retried finish sends what the first one sent.
    assert.equal((await journal.timed(check, 999_999)).elapsedMs, 81_235);
    return journal.read();
  });
  assert.equal(kept?.elapsedMs, 81_235);
  const first = noveltyFinishBody(kept!);
  assert.equal(first.elapsedMs, 81_235);
  assert.deepEqual(noveltyFinishBody(kept!), first);
  // The same saved key: the service replays the first finish instead of recording a second time.
  assert.equal(first.idempotencyKey, check.finishKey);
});
