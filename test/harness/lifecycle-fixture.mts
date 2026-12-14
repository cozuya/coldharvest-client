// Deliberate failing/timed-out subprocesses for the fixture's own qualification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { withCoupled } from '../helpers/coupled.mts';

const mode = process.env.CH_TEST_LIFECYCLE_MODE!;
test(`fixture lifecycle ${mode}`, { timeout: 30000 }, async (t) => {
  await withCoupled(t, async (f) => {
    const suffix = f.store.target.structured;
    const collection = f.db.collectionOf(f.store, 'participants');
    const original = await collection.countDocuments({});
    assert.equal(original, 1);
    f.advance(mode === 'one' ? 3600000 : 0);
    await fs.writeFile(
      process.env.CH_TEST_LIFECYCLE_MARKER!,
      JSON.stringify({
        databases: [f.store.target.structured, f.store.target.private],
        scratch: f.scratch,
        port: f.port,
        clock: Date.now(),
        suffix,
      })
    );
    if (mode === 'fail') throw new Error('Intentional fixture failure.');
    if (mode === 'timeout') {
      // Start the deliberately short workflow deadline only after real setup and
      // its ownership marker exist. Loading/migrations retain the outer bound.
      let pending: Promise<unknown> | undefined;
      await t.test('workflow deadline after fixture setup', { timeout: 50 }, async (work) => {
        pending = delay(60000, undefined, { signal: AbortSignal.any([f.signal, work.signal]) });
        await pending;
        assert.fail('Expected timeout.');
      });
      // node:test can settle a timed-out callback before its asynchronous work.
      // Drain that work before withCoupled tears down the database and files.
      await pending?.catch(() => {});
      return;
    }
    if (mode.startsWith('cancel')) {
      await delay(60000, undefined, { signal: f.signal });
      assert.fail('Expected cancellation.');
    }
    await delay(500, undefined, { signal: f.signal });
    assert.equal(await collection.countDocuments({}), original);
    await f.restart();
    assert.equal(await collection.countDocuments({}), original, 'server restart preserves only this case database');
  });
});
