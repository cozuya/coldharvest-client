import test from 'node:test';
import assert from 'node:assert/strict';
import { withInterrupt } from '../src/interrupt.ts';

test('signals abort only the cancellable work, and only while it runs', async () => {
  const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
  const exits: number[] = [];
  const exit = (code: number): never => {
    exits.push(code);
    return undefined as never;
  };
  let seen: AbortSignal | undefined;
  await withInterrupt(
    async (signal) => {
      seen = signal;
      assert.deepEqual(
        [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')],
        before.map((n) => n + 1)
      );
      process.emit('SIGTERM', 'SIGTERM');
      assert.equal(signal.aborted, true, 'the first signal aborts the work');
      assert.deepEqual(exits, []);
      process.emit('SIGINT', 'SIGINT');
      assert.deepEqual(exits, [130], 'a second signal exits immediately with 130');
    },
    { exit }
  );
  assert.equal(seen?.aborted, true);
  assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], before, 'handlers removed');
});

test('handlers are removed when the work fails', async () => {
  const before = process.listenerCount('SIGINT');
  await assert.rejects(
    withInterrupt(async () => {
      throw new Error('boom');
    }),
    /boom/
  );
  assert.equal(process.listenerCount('SIGINT'), before);
});
