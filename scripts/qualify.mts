// Owner-run exact-revision qualification; never called by ordinary tests or CI.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from './build.mts';
import { sha256File } from './pack-local.mts';
import { testProcess } from './test-coupled.mts';
import { EXIT } from '../src/exit-codes.ts';
import { headIdentity } from './evidence.mts';
import {
  COUPLED_SERVER_COMMIT,
  COUPLED_SERVER_TREE,
  LAUNCH_SERVER_COMMIT,
  LAUNCH_SERVER_TREE,
} from '../test/helpers/coupled-server.mts';
import { SEED_COMMIT, SEED_TREE } from '../test/helpers/seed-inventory.mts';

export interface QualificationStep {
  args: string[];
  env: NodeJS.ProcessEnv;
}
export function qualificationSteps(env: NodeJS.ProcessEnv): QualificationStep[] {
  if (env.COLDHARVEST_TEST_RUN) throw new Error('Do not qualify inside an active fixture.');
  if (
    Object.entries(env).some(([key, value]) => /^(NODE_OPTIONS|npm_config_node_options)$/i.test(key) && value?.trim())
  )
    throw new Error('Unset NODE_OPTIONS and npm_config_node_options before full qualification.');
  const legacy = env.COLDHARVEST_TEST_SERVER_ROOT;
  const launch = env.COLDHARVEST_TEST_LAUNCH_SERVER_ROOT;
  // #93: the launch suite's inventory case runs the real seed exporter from this checkout.
  const seed = env.COLDHARVEST_TEST_SEED_ROOT;
  const artifacts = env.COLDHARVEST_TEST_ARTIFACTS;
  if (![legacy, launch, seed, artifacts].every((value) => value && path.isAbsolute(value)))
    throw new Error(
      'Set absolute legacy and launch server roots, the seed root (COLDHARVEST_TEST_SEED_ROOT) and a new COLDHARVEST_TEST_ARTIFACTS directory.'
    );
  const clean = { ...env };
  for (const key of [
    'COLDHARVEST_TEST_SUITE',
    'COLDHARVEST_TEST_ARTIFACTS',
    'COLDHARVEST_TEST_PACK',
    'COLDHARVEST_TEST_PROFILE',
    'COLDHARVEST_TEST_SCRATCH',
  ])
    delete clean[key];
  return [
    ['check'],
    ['format:test'],
    ['test:integration'],
    ['test:coupled:harness'],
    ['test:coupled', '--suite', 'go-v1', '--workers', '6'],
    ['test:coupled', '--suite', 'launch', '--workers', '6'],
    ['test:scale'],
    ['format:check'],
  ].map((args) => ({
    args,
    env: {
      ...clean,
      COLDHARVEST_TEST_SERVER_ROOT: args.includes('launch') ? launch : legacy,
      ...(args.includes('launch') ? { COLDHARVEST_TEST_ARTIFACTS: artifacts } : {}),
    },
  }));
}

// The seam tests sequencing and fail-fast behavior without running qualification.
export async function executeQualificationSteps(
  steps: QualificationStep[],
  signal: AbortSignal,
  execute: (step: QualificationStep, signal: AbortSignal) => Promise<number>
) {
  const results: { args: string[]; elapsedMs: number }[] = [];
  for (const step of steps) {
    signal.throwIfAborted();
    const start = performance.now();
    const code = await execute(step, signal);
    signal.throwIfAborted();
    if (code !== 0) throw new Error(`Qualification failed: pnpm ${step.args.join(' ')} (exit ${code}).`);
    results.push({ args: step.args, elapsedMs: performance.now() - start });
  }
  return results;
}

export function qualificationIdentity(root: string) {
  const source = headIdentity(root);
  if (source.dirty) throw new Error(`Qualification requires a clean checkout without hidden index entries: ${root}`);
  return { root, commit: source.head, tree: source.headTree };
}
const inside = (directory: string, root: string) => directory === root || directory.startsWith(root + path.sep);

export function qualificationProcess(step: QualificationStep) {
  const entry = step.args[0];
  // Run the resource owner itself: pnpm may exit on a signal before its child has finished teardown.
  if (entry === 'test:coupled' || entry === 'test:coupled:harness')
    return {
      executable: process.execPath,
      args: [
        '--import',
        './test/helpers/real-tmpdir.mjs',
        entry === 'test:coupled' ? 'scripts/test-coupled.mts' : 'test/harness/coupled.test.mts',
        ...step.args.slice(1),
      ],
      // The owner bounds its workers and Docker operations itself. A pending mutating Docker command
      // can take 180 seconds before cleanup may safely inspect/remove resources; do not race that teardown.
      terminationGraceMs: null,
    };
  return { executable: 'pnpm', args: step.args, terminationGraceMs: 5000 };
}

export async function qualificationArtifactDirectory(requested: string, roots: string[]) {
  const parent = await fs.realpath(path.dirname(requested));
  const owner = await fs.stat(parent);
  if (process.getuid && owner.uid !== process.getuid()) throw new Error('Artifact parent must be owned by this user.');
  const artifacts = path.join(parent, path.basename(requested));
  if (roots.some((root) => inside(artifacts, root)))
    throw new Error('Keep qualification artifacts outside all source checkouts.');
  try {
    await fs.lstat(artifacts);
    throw new Error('Artifact directory must be new.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return artifacts;
}

export async function publishQualificationReceipt(
  file: string,
  value: unknown,
  signal: AbortSignal,
  write = (handle: Awaited<ReturnType<typeof fs.open>>, text: string) => handle.writeFile(text)
) {
  signal.throwIfAborted();
  // Open exclusively before cleanup ownership begins: never remove an earlier run's receipt on EEXIST.
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await write(handle, JSON.stringify(value, null, 2) + '\n');
    await handle.close();
    signal.throwIfAborted();
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(file);
    throw error;
  }
}

// pnpm can forward the terminal's signal a second time. Every signal requests the same cancellation;
// none may exit before the owned resource runner has finished its bounded teardown.
export async function withQualificationInterrupt<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    return await work(controller.signal);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function qualify(signal: AbortSignal) {
  if (process.argv.length !== 2) throw new Error('Qualification accepts no filters or arguments.');
  qualificationSteps(process.env); // Validate all required inputs before resolving paths.
  const legacy = await fs.realpath(process.env.COLDHARVEST_TEST_SERVER_ROOT!);
  const launch = await fs.realpath(process.env.COLDHARVEST_TEST_LAUNCH_SERVER_ROOT!);
  const seed = await fs.realpath(process.env.COLDHARVEST_TEST_SEED_ROOT!);
  const client = await fs.realpath(ROOT);
  if (new Set([legacy, launch, seed, client]).size !== 4) throw new Error('Use four distinct source checkouts.');
  const before = [
    qualificationIdentity(client),
    qualificationIdentity(legacy),
    qualificationIdentity(launch),
    qualificationIdentity(seed),
  ];
  for (const [index, commit, tree] of [
    [1, COUPLED_SERVER_COMMIT, COUPLED_SERVER_TREE],
    [2, LAUNCH_SERVER_COMMIT, LAUNCH_SERVER_TREE],
  ] as const) {
    if (before[index]!.commit !== commit || before[index]!.tree !== tree)
      throw new Error(`Server checkout does not match its pinned commit and tree: ${before[index]!.root}`);
    await fs.access(path.join(before[index]!.root, 'packages/db/dist/index.js'));
    await fs.access(path.join(before[index]!.root, 'apps/api/dist/server.js'));
  }
  if (before[3]!.commit !== SEED_COMMIT || before[3]!.tree !== SEED_TREE)
    throw new Error(`Seed checkout does not match its pinned commit and tree: ${before[3]!.root}`);
  const artifacts = await qualificationArtifactDirectory(process.env.COLDHARVEST_TEST_ARTIFACTS!, [
    client,
    legacy,
    launch,
    seed,
  ]);
  const steps = qualificationSteps({ ...process.env, COLDHARVEST_TEST_ARTIFACTS: artifacts });
  const version = execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim();
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  if (manifest.packageManager.split('@')[1].split('+')[0] !== version) throw new Error('Use the pinned pnpm version.');
  const results = await executeQualificationSteps(steps, signal, (step, abort) => {
    const command = qualificationProcess(step);
    return testProcess(command.args, step.env, abort, command.executable, command.terminationGraceMs);
  });
  const after = [
    qualificationIdentity(client),
    qualificationIdentity(legacy),
    qualificationIdentity(launch),
    qualificationIdentity(seed),
  ];
  if (JSON.stringify(before) !== JSON.stringify(after))
    throw new Error('Source identity changed during qualification.');
  const packedPath = path.join(artifacts, 'packed.json');
  const packed = JSON.parse(await fs.readFile(packedPath, 'utf8'));
  if (!inside(packed.tarball, artifacts) || sha256File(packed.tarball) !== packed.sha256)
    throw new Error('Retained tested package failed verification.');
  signal.throwIfAborted();
  await publishQualificationReceipt(
    path.join(artifacts, 'qualification.json'),
    {
      schema: 'coldharvest-qualification-v1',
      sources: before,
      node: process.version,
      pnpm: version,
      results,
      completedAt: new Date().toISOString(),
      package: { tarball: packed.tarball, sha256: packed.sha256, manifestSha256: sha256File(packedPath) },
    },
    signal
  );
  console.log(`Qualification passed. Exact-revision receipt: ${path.join(artifacts, 'qualification.json')}`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await withQualificationInterrupt(async (signal) => {
      await qualify(signal);
      return 0;
    });
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = error instanceof Error && error.name === 'AbortError' ? EXIT.interrupted : 1;
  }
}
