// Source-only deterministic qualification. Never imports provider credentials or normal databases.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from './build.mts';
import { packLocal, retainPacked } from './pack-local.mts';
import { createSharedMongo, removeSharedMongo, type SharedMongo } from '../test/helpers/coupled-mongo.mts';
import { coupledServer, launchServer } from '../test/helpers/coupled-server.mts';
import { fixtureToolchain } from '../test/helpers/toolchain.mts';

export function coupledOptions(args: string[]) {
  let workers = 6;
  let profile: string | undefined;
  let pattern: string | undefined;
  const files: string[] = [],
    launchFiles: string[] = [];
  let suite: 'go-v1' | 'launch' | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (['--workers', '--profile', '--test-name-pattern'].includes(arg)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value.`);
      if (arg === '--workers') {
        if (!/^[1-6]$/.test(value)) throw new Error('Use between one and six workers.');
        workers = Number(value);
      } else if (arg === '--profile') profile = path.resolve(value);
      else pattern = value;
    } else if (/^test\/coupled\/[a-z0-9-]+\.test\.mts$/.test(arg) || arg === 'test/harness/lifecycle-fixture.mts')
      files.push(arg);
    else if (arg === '--suite') {
      const value = args[++index];
      if (value !== 'go-v1' && value !== 'launch') throw new Error('--suite is go-v1 or launch.');
      suite = value;
    } else if (/^test\/coupled-launch\/[a-z0-9-]+\.test\.mts$/.test(arg)) launchFiles.push(arg);
    else throw new Error(`Unknown coupled-test argument: ${arg}`);
  }
  if (pattern) new RegExp(pattern);
  // The two suites need different server commits, so one run serves one of them.
  if ((launchFiles.length && (files.length || suite === 'go-v1')) || (suite === 'launch' && files.length))
    throw new Error('Run go-v1 and launch coupled tests separately.');
  if (launchFiles.length) suite = 'launch';
  return { workers, profile, pattern, files: suite === 'launch' ? launchFiles : files, suite: suite ?? 'go-v1' };
}

export async function testProcess(
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  executable = process.execPath,
  terminationGraceMs: number | null = 5000
) {
  signal.throwIfAborted();
  const childEnv = { ...env };
  // A runner invoked by the lifecycle tests starts a fresh test invocation, not a
  // recursive node:test worker inheriting the parent's internal runner identity.
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_WORKER_ID;
  const child = spawn(executable, args, {
    cwd: ROOT,
    env: childEnv,
    stdio: 'inherit',
    detached: process.platform !== 'win32',
  });
  let timer: NodeJS.Timeout | undefined;
  const kill = (value: NodeJS.Signals) => {
    try {
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, value);
      else child.kill(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  const abort = () => {
    kill('SIGTERM');
    if (terminationGraceMs !== null) timer ??= setTimeout(() => kill('SIGKILL'), terminationGraceMs);
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? 1));
    });
  } finally {
    signal.removeEventListener('abort', abort);
    if (timer) clearTimeout(timer);
    // A killed test runner can exit before its descendants. Reap the owned process group
    // before the outer fixture removes their databases, files or container.
    if (signal.aborted) kill('SIGKILL');
  }
}

export async function runCoupled(args: string[], signal: AbortSignal) {
  const options = coupledOptions(args);
  if (options.suite === 'launch') {
    process.env.COLDHARVEST_TEST_SUITE = 'launch';
    await launchServer();
  } else await coupledServer();
  const suiteDirectory = options.suite === 'launch' ? 'test/coupled-launch' : 'test/coupled';
  if (process.env.COLDHARVEST_TEST_RUN) throw new Error('Do not nest coupled runners inside an active test fixture.');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-coupled-run-'));
  const phases: Record<string, number> = {};
  const started = performance.now();
  let mongo: SharedMongo | undefined;
  let code = 1;
  let cleaned = false;
  const timed = async <T,>(name: string, work: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try {
      return await work();
    } finally {
      phases[name] = performance.now() - start;
    }
  };
  try {
    const files = options.files.length
      ? options.files
      : (await fs.readdir(path.join(ROOT, suiteDirectory)))
          .filter((file) => file.endsWith('.test.mts'))
          .sort()
          .map((file) => `${suiteDirectory}/${file}`);
    const env = { ...process.env, COLDHARVEST_TEST_SCRATCH: directory } as NodeJS.ProcessEnv;
    delete env.COLDHARVEST_TEST_PROFILE;
    delete env.COLDHARVEST_TEST_PACK;
    if (options.profile) {
      await fs.mkdir(options.profile, { recursive: true });
      env.COLDHARVEST_TEST_PROFILE = options.profile;
    }
    // Only the parent builds. Every installed case reads this immutable, verified artifact;
    // no worker can remove/rebuild dist underneath another worker.
    // Every packaged suite (a file named installed*.test.mts) shares this one pre-built tarball.
    if (files.some((file) => /\/installed(?:-[a-z-]+)?\.test\.mts$/.test(file))) {
      await timed('pack', async () => {
        const tools = fixtureToolchain(directory);
        const packed = tools.withPath(() => packLocal(path.join(directory, 'pack')));
        env.COLDHARVEST_TEST_PACK = path.join(directory, 'packed.json');
        await fs.writeFile(env.COLDHARVEST_TEST_PACK, JSON.stringify(packed), { mode: 0o600 });
        if (process.env.COLDHARVEST_TEST_ARTIFACTS) {
          env.COLDHARVEST_TEST_PACK = retainPacked(packed, process.env.COLDHARVEST_TEST_ARTIFACTS);
          console.log(`Retained tested package manifest: ${env.COLDHARVEST_TEST_PACK}`);
        }
      });
    } else if (process.env.COLDHARVEST_TEST_ARTIFACTS) {
      console.warn('No package retained: this selection excludes the installed-client tests.');
    }
    {
      mongo = await timed('mongoStart', () => createSharedMongo(directory, signal));
      env.COLDHARVEST_TEST_RUN = directory;
      console.log(
        `Shared isolated Mongo: ${mongo.container}; workers=${options.workers}; distinct database pairs per case.`
      );
    }
    code = await timed('tests', () =>
      testProcess(
        [
          '--test',
          `--test-concurrency=${options.workers}`,
          ...(options.pattern ? [`--test-name-pattern=${options.pattern}`] : []),
          ...files,
        ],
        env,
        signal
      )
    );
    return code;
  } finally {
    try {
      if (!mongo) {
        try {
          mongo = JSON.parse(await fs.readFile(path.join(directory, 'mongo.json'), 'utf8'));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const ownedMongo = mongo;
      if (ownedMongo) await timed('mongoCleanup', () => removeSharedMongo(ownedMongo));
      cleaned = true;
    } finally {
      const summary = {
        workers: options.workers,
        mongo: 'shared',
        code,
        cancelled: signal.aborted,
        cleaned,
        ms: performance.now() - started,
        phases,
        container: mongo?.container,
      };
      console.log(`Coupled timing: ${JSON.stringify(summary)}`);
      try {
        if (options.profile)
          await fs.writeFile(path.join(options.profile, 'run.json'), JSON.stringify(summary, null, 2) + '\n');
      } finally {
        if (cleaned) await fs.rm(directory, { recursive: true, force: true });
        else console.error(`Fixture cleanup failed; retained ownership receipt in ${directory}.`);
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    process.exitCode = await runCoupled(process.argv.slice(2), controller.signal);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (controller.signal.aborted) process.exitCode = 130;
  }
}
