// #156 HF: shard 1 of 4 of the subscription executor tests (test/subscription.suite.mts).
import { useShard } from './helpers/shard.mts';

useShard(0, 4);
await import('./subscription.suite.mts');
