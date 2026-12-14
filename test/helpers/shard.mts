import { test } from 'node:test';

/**
 * #156 HF: one large test module run as several test files. node:test runs the tests of one file one after another
 * (`--test-concurrency` spreads files, not tests), so a module of hundreds of subprocess-backed tests is split by
 * registration order: shard `index` of `count` registers every `count`-th top-level test, starting at `index`. Each
 * shard file calls `useShard` and then imports the module, so the module's own helpers stay shared and unchanged.
 *
 * The module writes `shard()(name, …)` where it would write `test(name, …)`: `shard()` returns node:test's own `test`
 * for this shard's cases, called at the module's line (node identifies a case by where it is registered, as
 * `--test-rerun-failures` does), and a function that registers nothing for the others. Imported without a shard
 * (a run of the module itself), it registers nothing, rather than every case one after another again.
 */
let shard_: { index: number; count: number } | null = null;
let registered = 0;
const skipped = () => Promise.resolve();
// The same shape as `test`, so `shard().skip(…)` and the like register nothing either for another shard's case.
const none = Object.assign(skipped, { skip: skipped, todo: skipped, only: skipped }) as unknown as typeof test;
export function useShard(index: number, count: number): void {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 0 || index >= count)
    throw new Error(`Invalid test shard ${index} of ${count}.`);
  if (registered) throw new Error('A test shard is chosen before any test is registered.');
  shard_ = { index, count };
}
export function shard(): typeof test {
  const ordinal = registered++;
  return shard_ && ordinal % shard_.count === shard_.index ? test : none;
}
