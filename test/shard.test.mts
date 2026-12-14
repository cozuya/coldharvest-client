import { test } from 'node:test';
import assert from 'node:assert/strict';

// Each copy of the helper keeps its own registration count, as each shard file's process does.
async function registered(index: number, count: number, cases: (string | undefined)[]): Promise<number[]> {
  const helper = (await import(
    `./helpers/shard.mts?shard=${index}-${count}-${Math.random()}`
  )) as typeof import('./helpers/shard.mts');
  helper.useShard(index, count);
  return cases.flatMap((group, at) => (helper.shard(group) === test ? [at] : []));
}

test('a shard registers every count-th case, and every case of a named group in one shard', async () => {
  const cases = [undefined, 'apart', undefined, undefined, 'apart', undefined, undefined, 'apart', undefined];
  const shards = await Promise.all([0, 1, 2, 3].map((index) => registered(index, 4, cases)));
  // Every case registers exactly once.
  assert.deepEqual(
    shards.flat().sort((a, b) => a - b),
    cases.map((_, at) => at)
  );
  // The group's cases share one shard; the others keep the shard their place in the order gives them.
  assert.ok(shards.some((cases) => [1, 4, 7].every((at) => cases.includes(at))));
  for (const [at, group] of cases.entries())
    if (group === undefined) assert.ok(shards[at % 4]!.includes(at), `case ${at}`);
});
