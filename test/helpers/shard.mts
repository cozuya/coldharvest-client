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
// Each named group's shard, in the order the groups first appear.
const groups = new Map<string, number>();
const skipped = () => Promise.resolve();
// The same shape as `test`, so `shard().skip(…)` and the like register nothing either for another shard's case.
const none = Object.assign(skipped, { skip: skipped, todo: skipped, only: skipped }) as unknown as typeof test;
export function useShard(index: number, count: number): void {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 0 || index >= count)
    throw new Error(`Invalid test shard ${index} of ${count}.`);
  if (registered) throw new Error('A test shard is chosen before any test is registered.');
  shard_ = { index, count };
}
/**
 * `together`: every case of one named group registers in the same shard, so they run one after another and never
 * overlap (cases that load the filesystem heavily, and cases whose short deadline such load can overrun). A grouped case
 * still takes its place in the registration order, so every other case keeps its shard.
 */
export function shard(together?: string): typeof test {
  const ordinal = registered++;
  if (!shard_) return none;
  const index = together === undefined ? ordinal % shard_.count : groupShard(together, shard_.count);
  return index === shard_.index ? test : none;
}
function groupShard(group: string, count: number): number {
  if (!groups.has(group)) groups.set(group, groups.size % count);
  return groups.get(group)!;
}
