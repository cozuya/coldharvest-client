// Source-only ordinary CI orchestration. No provider calls, qualification or runner setup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const LANES = ['minimum', 'current'] as const;
type Lane = (typeof LANES)[number];
const COMMANDS = ['install', 'check', 'format:test', 'test:integration', 'clean'] as const;
type Context = { root: string; workspace: string; sha: string; run: string; attempt: string; os: string };
type Result = { name: string; state: 'pending' | 'running' | 'passed' | 'failed'; exit: number | null };
type Receipt = {
  schema: 1;
  sha: string;
  tree: string;
  run: string;
  attempt: string;
  os: string;
  lane: Lane;
  node: string;
  pnpm: string;
  state: 'running' | 'passed' | 'failed';
  commands: Result[];
  error?: string;
};
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
export function ciGitEnvironment(env = process.env): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TEMPLATE_DIR: '',
  };
}
function readGit(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, { cwd, env: ciGitEnvironment(), encoding: 'utf8', timeout: 30_000 });
  if (result.error || result.status !== 0) throw new Error('Git source check failed.');
  return result.stdout.trim();
}
export function requireGitSupport(env: NodeJS.ProcessEnv) {
  const result = spawnSync('git', ['--no-lazy-fetch', 'version'], {
    env: ciGitEnvironment(env),
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.error || result.status !== 0)
    throw new Error(
      'Ordinary checks require Git with --no-lazy-fetch support on the isolated lane PATH (the system Git, or CH_CI_GIT).'
    );
}
function context(env = process.env): Context {
  const {
    CH_CI_ROOT: root,
    GITHUB_WORKSPACE: workspace,
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt,
    RUNNER_OS: os,
  } = env;
  if (!root || !workspace || !sha || !run || !attempt || !os) throw new Error('Missing CI identity.');
  if (
    !path.isAbsolute(root) ||
    !path.isAbsolute(workspace) ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !/^\d+$/.test(run) ||
    !/^\d+$/.test(attempt) ||
    !['Linux', 'macOS'].includes(os)
  )
    throw new Error('Invalid CI identity.');
  if (
    fs.lstatSync(root).isSymbolicLink() ||
    fs.readFileSync(path.join(root, '.client-ci-owned'), 'utf8').trim() !== `${run}:${attempt}`
  )
    throw new Error('CI directory ownership mismatch.');
  return { root, workspace, sha, run, attempt, os };
}
export function supportedNode(lane: Lane, version: string) {
  return lane === 'minimum'
    ? version === 'v24.12.0'
    : /^v24\.(\d+)\.\d+$/.test(version) && Number(version.split('.')[1]) >= 12;
}
/** Test files run at once in a lane: six, or one per core on a smaller runner. */
export function laneTestConcurrency(cores = os.availableParallelism()) {
  return Math.max(1, Math.min(6, cores));
}
function writeReceipt(file: string, receipt: Receipt) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
// `git`: the workflow's chosen Git (CH_CI_GIT), an absolute path. A hosted macOS image's system Git predates
// --no-lazy-fetch, so the workflow picks the first Git on the runner's PATH that has it; the lane then uses that Git
// alone, ahead of the system search. Without one, the system Git is used.
function toolEnvironment(directory: string, pnpm: string, git?: string): NodeJS.ProcessEnv {
  if (!path.isAbsolute(pnpm)) throw new Error('Select an absolute action-installed pnpm.');
  fs.accessSync(pnpm, fs.constants.X_OK);
  if (git !== undefined) {
    if (!path.isAbsolute(git)) throw new Error('CH_CI_GIT must be an absolute path to a Git executable.');
    fs.accessSync(git, fs.constants.X_OK);
  }
  const bin = path.join(directory, 'bin');
  fs.mkdirSync(bin);
  if (git !== undefined)
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nexec ${quote(git)} "$@"\n`, { mode: 0o700 });
  const node = fs.realpathSync(process.execPath);
  const npm = fs.realpathSync(path.join(path.dirname(node), 'npm'));
  if (
    path.basename(npm) !== 'npm-cli.js' ||
    JSON.parse(fs.readFileSync(path.join(path.dirname(npm), '../package.json'), 'utf8')).name !== 'npm'
  )
    throw new Error('Selected Node must include its own npm.');
  // npx comes with npm: tests that run a package through npx (c#160) need the selected Node's own, as a participant has.
  const npx = path.join(path.dirname(npm), 'npx-cli.js');
  if (!fs.existsSync(npx)) throw new Error('Selected Node must include its own npx.');
  fs.symlinkSync(node, path.join(bin, 'node'));
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nexec ${quote(node)} ${quote(npm)} "$@"\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\nexec ${quote(node)} ${quote(npx)} "$@"\n`, { mode: 0o700 });
  fs.writeFileSync(
    path.join(bin, 'pnpm'),
    `#!/bin/sh\nexport PNPM_CONFIG_STORE_DIR=${quote(path.join(directory, 'store'))}\nexec ${quote(pnpm)} "$@"\n`,
    { mode: 0o700 }
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(?:npm_|pnpm_|corepack_|node_options$|git_)/i.test(key))
  );
  for (const name of ['tmp', 'prefix', 'cache', 'config', 'data', 'state']) fs.mkdirSync(path.join(directory, name));
  const config = path.join(directory, 'npmrc');
  const globalConfig = path.join(directory, 'global-npmrc');
  fs.writeFileSync(config, '', { mode: 0o600 });
  fs.writeFileSync(globalConfig, '', { mode: 0o600 });
  const selected = {
    ...ciGitEnvironment(env),
    PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
    NPM_CONFIG_USERCONFIG: config,
    NPM_CONFIG_GLOBALCONFIG: globalConfig,
    NPM_CONFIG_PREFIX: path.join(directory, 'prefix'),
    NPM_CONFIG_CACHE: path.join(directory, 'cache'),
    PNPM_HOME: path.join(directory, 'pnpm-home'),
    XDG_CACHE_HOME: path.join(directory, 'cache'),
    XDG_CONFIG_HOME: path.join(directory, 'config'),
    XDG_DATA_HOME: path.join(directory, 'data'),
    XDG_STATE_HOME: path.join(directory, 'state'),
    TMPDIR: path.join(directory, 'tmp'),
    // `pnpm test` runs up to six test files at once; a hosted runner with fewer cores runs one per core, so a test's
    // own deadlines are not spent waiting for a core (a hosted macOS runner has three).
    CH_TEST_CONCURRENCY: String(laneTestConcurrency()),
  };
  const npmVersion = spawnSync('npm', ['--version'], { env: selected, encoding: 'utf8', timeout: 30_000 });
  if (npmVersion.error || npmVersion.status !== 0) throw new Error('Selected npm configuration is unusable.');
  const npxVersion = spawnSync('npx', ['--version'], { env: selected, encoding: 'utf8', timeout: 30_000 });
  if (npxVersion.error || npxVersion.status !== 0 || npxVersion.stdout.trim() !== npmVersion.stdout.trim())
    throw new Error('Selected npx is unusable.');
  return selected;
}
export function runLane(lane: Lane, pnpm: string, env = process.env, nodeVersion = process.version): number {
  // Unit fixtures inject a version independently of the developer's supported Node major.
  // The CLI always uses process.version; this is not an environment/configuration bypass.
  const c = context(env);
  const results = path.join(c.root, 'results', lane);
  fs.mkdirSync(results, { recursive: true, mode: 0o700 });
  const file = path.join(results, 'receipt.json');
  if (fs.existsSync(file)) throw new Error('Lane already attempted; use a fresh CI run directory.');
  const receipt: Receipt = {
    schema: 1,
    sha: c.sha,
    tree: '',
    run: c.run,
    attempt: c.attempt,
    os: c.os,
    lane,
    node: nodeVersion,
    pnpm: '',
    state: 'running',
    commands: COMMANDS.map((name) => ({ name, state: 'pending', exit: null })),
  };
  writeReceipt(file, receipt);
  try {
    if (!supportedNode(lane, nodeVersion)) throw new Error('Wrong Node version for lane.');
    if ((process.platform === 'linux' ? 'Linux' : process.platform === 'darwin' ? 'macOS' : '') !== c.os)
      throw new Error('Runner OS does not match actual platform.');
    if (readGit(c.workspace, 'rev-parse', 'HEAD') !== c.sha || readGit(c.workspace, 'status', '--porcelain'))
      throw new Error('Checkout must be clean at the selected SHA.');
    const directory = path.join(c.root, lane);
    fs.mkdirSync(directory); // Never reuse another lane's install, results or source.
    const source = path.join(directory, 'source');
    const tools = toolEnvironment(directory, pnpm, env.CH_CI_GIT || undefined);
    // Observer tests require this capability; reject an older system Git before clone/install.
    requireGitSupport(tools);
    const clone = spawnSync('git', ['clone', '--no-hardlinks', '--no-checkout', '--', c.workspace, source], {
      env: tools,
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (clone.error || clone.status !== 0) throw new Error('Local source clone failed.');
    readGit(source, 'checkout', '--detach', c.sha);
    if (readGit(source, 'rev-parse', 'HEAD') !== c.sha) throw new Error('Lane source mismatch.');
    receipt.tree = readGit(source, 'rev-parse', 'HEAD^{tree}');
    const pinned = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'))
      .packageManager.split('+')[0]
      .slice(5);
    const version = spawnSync('pnpm', ['--version'], { cwd: source, env: tools, encoding: 'utf8', timeout: 30_000 });
    if (version.error || version.status !== 0 || version.stdout.trim() !== pinned)
      throw new Error('pnpm pin mismatch.');
    receipt.pnpm = version.stdout.trim();
    for (const step of receipt.commands) {
      step.state = 'running';
      writeReceipt(file, receipt);
      const log = path.join(results, `${step.name.replaceAll(':', '-')}.log`);
      const fd = fs.openSync(log, 'wx', 0o600);
      try {
        const args = step.name === 'install' ? ['install', '--frozen-lockfile'] : [step.name];
        const result =
          step.name === 'clean'
            ? spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], {
                cwd: source,
                env: tools,
                encoding: 'utf8',
                timeout: 30_000,
              })
            : spawnSync('pnpm', args, { cwd: source, env: tools, stdio: ['ignore', fd, fd] });
        if (step.name === 'clean') fs.writeSync(fd, `${result.stdout ?? ''}${result.stderr ?? ''}`);
        step.exit = result.status;
        step.state =
          !result.error &&
          result.status === 0 &&
          (step.name !== 'clean' ||
            (!result.stdout?.toString().trim() &&
              readGit(source, 'rev-parse', 'HEAD') === c.sha &&
              readGit(source, 'rev-parse', 'HEAD^{tree}') === receipt.tree))
            ? 'passed'
            : 'failed';
      } finally {
        fs.closeSync(fd);
      }
      writeReceipt(file, receipt);
      console.log(`${lane}: ${step.name} ${step.state}; log=${log}`);
      if (step.state !== 'passed') throw new Error(`Required command failed: ${step.name}`);
    }
    receipt.state = 'passed';
  } catch (error) {
    receipt.state = 'failed';
    receipt.error = error instanceof Error ? error.message : 'Lane failed.';
  }
  writeReceipt(file, receipt);
  console.log(`${lane}: ${receipt.state}; Node ${receipt.node}; SHA ${receipt.sha}; ${receipt.error ?? ''}`);
  return receipt.state === 'passed' ? 0 : 1;
}
export function report(env = process.env) {
  const c = context(env);
  const tree = readGit(c.workspace, 'rev-parse', `${c.sha}^{tree}`);
  const rows = LANES.map((lane) => {
    let receipt: Receipt | undefined;
    try {
      receipt = JSON.parse(fs.readFileSync(path.join(c.root, 'results', lane, 'receipt.json'), 'utf8'));
    } catch {}
    const outcomes = env[`CH_CI_${lane.toUpperCase()}_OUTCOMES`]?.split(',');
    const passed =
      outcomes?.length === 3 &&
      outcomes.every((x) => x === 'success') &&
      receipt?.schema === 1 &&
      receipt.sha === c.sha &&
      receipt.tree === tree &&
      receipt.run === c.run &&
      receipt.attempt === c.attempt &&
      receipt.os === c.os &&
      receipt.lane === lane &&
      receipt.state === 'passed' &&
      supportedNode(lane, receipt.node) &&
      receipt.commands?.length === COMMANDS.length &&
      receipt.commands.every((x, i) => x.name === COMMANDS[i] && x.state === 'passed' && x.exit === 0);
    return {
      lane,
      node: receipt?.node ?? 'not recorded',
      state: passed ? 'passed' : 'failed / incomplete',
      outcomes: outcomes?.join(',') ?? 'missing',
    };
  });
  const text =
    [
      `Client ordinary CI: ${c.sha}`,
      `Tree: ${tree}`,
      `Runner OS: ${c.os}; run ${c.run}, attempt ${c.attempt}`,
      ...rows.map((x) => `${x.lane}: ${x.state}; Node ${x.node}; setup-node/setup-pnpm/checks=${x.outcomes}`),
      'Both Node lanes are required on this runner; each other OS runs as its own job.',
      'Platform skips remain in the command logs (macOS excludes Linux/native computation and util-linux PTY cases).',
      'Ordinary CI does not run the full Linux/Fastify/Mongo qualification or live provider inference.',
    ].join('\n') + '\n';
  fs.mkdirSync(path.join(c.root, 'results'), { recursive: true });
  fs.writeFileSync(path.join(c.root, 'results', 'summary.txt'), text);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, '```text\n' + text + '```\n');
  console.log(text);
  return rows.every((x) => x.state === 'passed') ? 0 : 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, lane, pnpm] = process.argv.slice(2);
    if (command === 'report' && !lane) process.exitCode = report();
    else if (command === 'run' && LANES.includes(lane as Lane) && pnpm) process.exitCode = runLane(lane as Lane, pnpm);
    else throw new Error('Usage: ci-lanes.mts run minimum|current /absolute/pnpm | report');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'CI orchestration failed.');
    process.exitCode = 1;
  }
}
