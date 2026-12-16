// #93: CH's seed inventory written by the real seed exporter (cozuya/coldharvest-seed `pnpm export`), from synthetic
// seed parts, into a coupled case's isolated research database. The seed store is its own throwaway database on the
// same disposable Mongo. Opt-in like the server: COLDHARVEST_TEST_SEED_ROOT names a clean checkout of the pinned seed
// commit with its dependencies installed. The installed client never loads this helper or a seed checkout.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LaunchFixture } from './launch-coupled.mts';

// The exporter of seed #3 / server #93: the server's inventory rows, refresh lifecycle and CH write guards. Seed
// 1569ac2 (origin/mvp-math, the code of the real export; 8c8fde9 vendors the server's 0047 inventory validator, which
// every launch database since 0047 carries); 91d8561 checked only the 0018 validator. #189 moves it to 7290b7b
// (origin/mvp-math): server 0ca0e92 carries 0053-inventory-license, which the seed checks against when
// SEED_CH_MIGRATION names it (seed 4ccea96). 0.1.15 moves it to 43b0f04, the final export's commit, to which seed main
// fast-forwards: its exporter targets 0053 by default, as hosted CH does.
export const SEED_COMMIT = '43b0f0438b743dce76d8dcbce0064195030705b0';
export const SEED_TREE = '914a3e584ebd0190908d947ae10b28e9a8a3a299';

async function loadSeed() {
  const root = process.env.COLDHARVEST_TEST_SEED_ROOT;
  if (!root || !path.isAbsolute(root))
    throw new Error('Set COLDHARVEST_TEST_SEED_ROOT to a clean checkout of the pinned seed commit with dependencies.');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (
    git('rev-parse', 'HEAD') !== SEED_COMMIT ||
    git('rev-parse', 'HEAD^{tree}') !== SEED_TREE ||
    git('status', '--porcelain', '--untracked-files=no')
  )
    throw new Error('Coupled inventory tests require the clean pinned seed commit.');
  // The exporter reads its target migration once, as its module loads: its own default, never a caller's override.
  delete process.env.SEED_CH_MIGRATION;
  const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
  const [config, db, exporter, mongodb] = await Promise.all([
    load('scripts/config.mts'),
    load('scripts/db.mts'),
    load('scripts/export.mts'),
    // The seed's own driver, so the exporter's CH handle is the one it was written against.
    import(pathToFileURL(createRequire(path.join(root, 'package.json')).resolve('mongodb')).href),
  ]);
  return { root, ...config, ...db, ...exporter, MongoClient: mongodb.MongoClient };
}
let loaded: ReturnType<typeof loadSeed> | undefined;
const seedModules = () => (loaded ??= loadSeed());

/** One synthetic seed part on the menu: an open problem with a mapped field, its item and sighting. */
export interface SyntheticPart {
  readonly n: number;
  readonly significance?: number;
  readonly status?: string;
  readonly statement?: string;
  readonly menu?: boolean;
}
export const seedPartId = (n: number) => `synthetic:problems/${n}#main#a`;

/**
 * The seed store for one coupled case and an `export` that runs the exporter's real plan and write against the
 * case's CH research database, exactly as `pnpm export` with SEED_CH_URI does.
 */
export async function seedInventory(f: LaunchFixture) {
  const seed = await seedModules();
  const dataDir = await fs.mkdtemp(path.join(f.scratch, 'seed-data-'));
  const store = await seed.openStore({
    ...seed.loadConfig({
      SEED_MONGO_URI: f.mongoUri,
      SEED_DB: `coldharvest_seed_test_${randomBytes(6).toString('hex')}`,
    }),
    dataDir,
  });
  const client = await seed.MongoClient.connect(f.mongoUri);
  const ch = client.db(f.research);
  f.cleanup(async () => {
    await store.db.dropDatabase();
    await store.close();
    await client.close();
  });
  await store.sources.insertOne({ _id: 'synthetic', url: 'https://github.com/example/synthetic', kind: 'git' });
  await store.snapshots.insertOne({ _id: 'snap-1', commit: 'c0ffee', commitDate: '2026-11-20T00:00:00Z' });
  const doc = (p: SyntheticPart) => ({
    _id: seedPartId(p.n),
    itemId: `synthetic:problems/${p.n}`,
    sourceKey: 'synthetic',
    sourceRecordKey: `problems/${p.n}`,
    collection: 'problems',
    sightingId: `sighting-${p.n}`,
    extractionId: `extraction-${p.n}`,
    passId: 'pass-1',
    theorem: 'main',
    label: 'a',
    statement: {
      start: 0,
      end: 10,
      text: p.statement ?? `Is synthetic inventory problem ${p.n} true for every positive integer $n$?`,
    },
    spanWidened: false,
    context: { start: 0, end: 10, text: `Let synthetic problem ${p.n} be defined for every positive integer.` },
    notation: null,
    status: p.status ?? 'open',
    statusEvidence: { start: 0, end: 4, text: 'Open.' },
    recordedStatus: p.status ?? 'open',
    workType: 1,
    difficultyPrior: null,
    significance: p.significance ?? 3,
    attention: 'low',
    flags: [],
    held: null,
    coveredBy: null,
    menu: p.menu ?? true,
    derivedAt: new Date(),
  });
  return {
    store,
    /** Adds parts with their items and sightings, as the seed's pull and derive leave them. */
    async add(...parts: SyntheticPart[]) {
      for (const p of parts) {
        await store.sightings.insertOne({
          _id: `sighting-${p.n}`,
          sourceKey: 'synthetic',
          sourceRecordKey: `problems/${p.n}`,
          rawSha256: `sighting-${p.n}`,
          snapshotId: 'snap-1',
          path: `problems/${p.n}.md`,
        });
        await store.items.insertOne({
          _id: `synthetic:problems/${p.n}`,
          sourceKey: 'synthetic',
          sourceRecordKey: `problems/${p.n}`,
          title: `Synthetic inventory problem ${p.n}`,
          description: 'A synthetic question.',
          fields: ['Mathematics'],
          subfield: null,
          ids: {},
        });
      }
      await store.parts.insertMany(parts.map(doc));
    },
    /** Changes one part as a later pull would. */
    async change(n: number, set: Record<string, unknown>) {
      await store.parts.updateOne({ _id: seedPartId(n) }, { $set: set });
    },
    /** The real export: plan from CH's own rows, then write. Returns the rows written. */
    async export(now = new Date()): Promise<number> {
      const plan = await seed.planExport(store, dataDir, { ch, now });
      return seed.runExport(store, ch, plan, now);
    },
  };
}
