// #156 HF: shard 3 of 4 of the subscription executor tests (test/subscription.suite.mts).
import { useShard } from './helpers/shard.mts';

useShard(2, 4);
await import('./subscription.suite.mts');
