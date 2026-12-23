import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  report,
  runLane,
  supportedNode,
  ciGitEnvironment,
  requireGitSupport,
  laneTestConcurrency,
} from '../scripts/ci-lanes.mts';
/**
 * The Git a lane runs: the system Git where it supports --no-lazy-fetch, else the first such Git on this process's PATH
 * (inside a lane on a hosted Mac, the workflow's chosen Git, since the image's system Git predates the option).
 */
function laneGit() {
  for (const search of ['/usr/bin:/bin:/usr/sbin:/sbin', process.env.PATH ?? '']) {
    const git = spawnSync('/bin/sh', ['-c', 'command -v git'], {
      env: { PATH: search },
      encoding: 'utf8',
    }).stdout.trim();
    if (git && spawnSync(git, ['--no-lazy-fetch', 'version'], { env: ciGitEnvironment() }).status === 0) return git;
  }
  throw new Error('No Git with --no-lazy-fetch support: ordinary checks require one.');
}
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function fixture(t: TestContext, fail = '', dirty = false) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ci-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'run'),
    workspace = path.join(temp, 'repo');
  fs.mkdirSync(root);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(root, '.client-ci-owned'), '123:2\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', workspace, ...args], {
      env: ciGitEnvironment(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(workspace, 'package.json'), '{"packageManager":"pnpm@11.25.0"}');
  fs.writeFileSync(path.join(workspace, 'tracked'), 'unchanged');
  fs.writeFileSync(path.join(workspace, '.gitignore'), 'node_modules\n');
  git('add', '.');
  git('commit', '-m', 'fixture');
  const fake = path.join(temp, 'pnpm');
  fs.writeFileSync(
    fake,
    `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),store=process.env.PNPM_CONFIG_STORE_DIR;
if(!store)process.exit(19);
if(args[0]==='--version'){console.log('11.25.0');process.exit(0);}
fs.appendFileSync(${JSON.stringify(path.join(temp, 'calls'))},JSON.stringify({args,store,cwd:process.cwd(),env:Object.fromEntries(['PATH','NPM_CONFIG_PREFIX','NPM_CONFIG_CACHE','NPM_CONFIG_USERCONFIG','XDG_STATE_HOME','TMPDIR','CH_TEST_CONCURRENCY'].map(k=>[k,process.env[k]]))})+'\\n');
if(args[0]==='install'){if(args[1]!=='--frozen-lockfile')process.exit(20);fs.mkdirSync('node_modules');}
if(${JSON.stringify(dirty)}&&args[0]==='check')fs.writeFileSync('tracked','changed');
if(args[0]===${JSON.stringify(fail)})process.exit(7);
`,
    { mode: 0o700 }
  );
  const env = {
    ...process.env,
    CH_CI_ROOT: root,
    GITHUB_WORKSPACE: workspace,
    GITHUB_SHA: git('rev-parse', 'HEAD'),
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2',
    RUNNER_OS: process.platform === 'darwin' ? 'macOS' : 'Linux',
    GITHUB_STEP_SUMMARY: path.join(temp, 'summary.md'),
    CH_CI_MINIMUM_OUTCOMES: 'success,success,success',
    CH_CI_CURRENT_OUTCOMES: 'success,success,success',
  };
  return {
    root,
    workspace,
    fake,
    env,
    git,
    calls: () =>
      fs
        .readFileSync(path.join(temp, 'calls'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    receipt: (lane = 'current') =>
      JSON.parse(fs.readFileSync(path.join(root, 'results', lane, 'receipt.json'), 'utf8')),
    write: (lane: string, value: unknown) => {
      fs.mkdirSync(path.join(root, 'results', lane), { recursive: true });
      fs.writeFileSync(path.join(root, 'results', lane, 'receipt.json'), JSON.stringify(value));
    },
  };
}
test('the public workflow runs only on GitHub-hosted runners, for pushes and pull requests', () => {
  const workflows = path.join(project, '.github/workflows');
  // No workflow may name a self-hosted runner: a fork's pull request can change the file it runs.
  const hosted = /^(ubuntu-24\.04(-arm)?|macos-15)$/;
  for (const name of fs.readdirSync(workflows)) {
    const lines = fs.readFileSync(path.join(workflows, name), 'utf8').split('\n');
    // Every runner selection is one line: a hosted label, or one matrix key. A block form (a list or a group) fails.
    const keys = new Set<string>();
    const selections = lines.flatMap((line) => /^\s*runs-on:(.*)$/.exec(line)?.[1]?.trim() ?? []);
    assert.ok(selections.length > 0, name);
    for (const value of selections) {
      const key = /^\$\{\{ matrix\.(\w+) \}\}$/.exec(value)?.[1];
      if (key) keys.add(key);
      else assert.match(value, hosted, `${name}: runs-on: ${value}`);
    }
    // Every value given to such a key, in any layout (`key: v`, `key: [a, b]`, `{ …, key: v }`, a list under `key:`).
    // An `exclude:` list only removes combinations, so its entries name no runner.
    const indent = (line: string) => line.search(/\S/);
    // The keys enclosing line i, nearest first.
    const ancestors = (i: number) => {
      const found: string[] = [];
      let level = indent(lines[i]!);
      for (let j = i - 1; j >= 0 && level > 0; j--) {
        if (!lines[j]!.trim() || indent(lines[j]!) >= level) continue;
        found.push(lines[j]!.trim());
        level = indent(lines[j]!);
      }
      return found;
    };
    // Only a matrix's own `exclude:` list (`strategy: matrix: exclude:`) is exempt.
    const excluded = (i: number) => {
      const up = ancestors(i);
      const at = up.indexOf('exclude:');
      return at >= 0 && up[at + 1] === 'matrix:' && up[at + 2] === 'strategy:';
    };
    // Every job has its own time limit: a `timeout-minutes:` beside its `runs-on:` (a step's limit does not count).
    lines.forEach((line, i) => {
      if (!/^\s*runs-on:/.test(line)) return;
      const level = indent(line);
      let start = i;
      while (start > 0 && !(lines[start - 1]!.trim() && indent(lines[start - 1]!) < level)) start--;
      let end = i + 1;
      while (end < lines.length && !(lines[end]!.trim() && indent(lines[end]!) < level)) end++;
      const own = lines
        .slice(start, end)
        .filter((other) => indent(other) === level && /^\s*timeout-minutes: \d+$/.test(other));
      assert.equal(own.length, 1, `${name}: the job at line ${i + 1} needs its own timeout-minutes`);
    });
    for (const key of keys) {
      const values: string[] = [];
      lines.forEach((line, i) => {
        if (excluded(i)) return;
        for (const m of line.matchAll(new RegExp(`(^|[\\s{,-])${key}:(.*)$`, 'g'))) {
          const rest = m[2]!.trim();
          if (rest.startsWith('[')) values.push(...rest.slice(1, rest.indexOf(']')).split(','));
          else if (rest) values.push(rest.split(/[,}]/)[0]!);
          else {
            const level = indent(line);
            for (const next of lines.slice(i + 1)) {
              if (next.trim() && indent(next) <= level) break;
              const item = /^\s*-\s*(.+)$/.exec(next)?.[1];
              if (item) values.push(item);
            }
          }
        }
      });
      assert.ok(values.length > 0, `${name}: matrix.${key} has no values`);
      for (const value of values) assert.match(value.trim(), hosted, `${name}: matrix.${key}`);
    }
    assert.doesNotMatch(lines.join('\n'), /self-hosted|ch-client-(linux|mac)|linux\.lock|pull_request_target/i, name);
  }
  const workflow = fs.readFileSync(path.join(workflows, 'ci.yml'), 'utf8');
  assert.equal((workflow.match(/^  \w+:\n/gm) ?? []).filter((x) => x === '  check:\n').length, 1);
  assert.match(workflow, /on:\n  push:\n    branches: \[main\]\n  pull_request:\n  workflow_dispatch:\n/);
  assert.match(workflow, /matrix:\n        os: \[ubuntu-24\.04, macos-15\]\n/);
  // macOS runs only for a manual run: a hosted macOS job no runner takes is cancelled and fails the commit's check.
  assert.match(
    workflow,
    /\n        exclude:\n          - os: \$\{\{ github\.event_name != 'workflow_dispatch' && 'macos-15' \|\| 'none' \}\}\n/
  );
  // The release archives build only inside the release pipeline or a manual run: a tag starts one pipeline.
  const standalone = fs.readFileSync(path.join(workflows, 'standalone.yml'), 'utf8');
  assert.match(
    standalone,
    /\non:\n  workflow_call:\n(?:    .*\n)+  workflow_dispatch:\n\npermissions:\n  contents: read\n/
  );
  assert.doesNotMatch(standalone, /\n  push:|contents: write|id-token/);
  assert.doesNotMatch(workflow, /\$\{\{ secrets\.|continue-on-error:|needs:/);
  assert.match(workflow, /name: client-checks-\$\{\{ matrix\.os \}\}/);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /timeout-minutes: 150\n/);
  // A newer push to a branch or pull request supersedes its check; a rerun never cancels the current tip's.
  assert.match(
    workflow,
    /concurrency:\n  group: client-checks-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\$\{\{ github\.run_attempt != '1' && format\('-rerun-\{0\}', github\.run_id\) \|\| '' \}\}\n  cancel-in-progress: true\n/
  );
  assert.equal(
    (workflow.match(/node scripts\/ci-lanes\.mts run (?:minimum|current) "\$\(command -v pnpm\)"\n/g) ?? []).length,
    2
  );
  assert.match(workflow, /id: node_current\n\s+if: \$\{\{ !cancelled\(\) && steps.prepare.outcome == 'success' \}\}/);
  assert.match(
    workflow,
    /id: pnpm_current\n\s+if: \$\{\{ !cancelled\(\) && steps.node_current.outcome == 'success' \}\}/
  );
  assert.match(workflow, /id: current\n\s+if: \$\{\{ !cancelled\(\) && steps.pnpm_current.outcome == 'success' \}\}/);
  assert.equal((workflow.match(/run_install: false/g) ?? []).length, 2);
  for (const lane of ['minimum', 'current']) {
    const block = workflow.split(`id: pnpm_${lane}\n`)[1]!.split('      - ')[0]!;
    for (const key of ['PNPM_CONFIG_STORE_DIR', 'npm_config_store_dir', 'NPM_CONFIG_CACHE', 'XDG_DATA_HOME'])
      assert.match(block, new RegExp(`${key}: \\$\\{\\{ env.CH_CI_ROOT \\}\\}/setup-${lane}/`));
  }
});
test('Node lanes require the exact minimum and a supported current 24 release', () => {
  assert.equal(supportedNode('minimum', 'v24.12.0'), true);
  for (const version of ['v24.12.1', 'v24.11.0', 'v25.0.0']) assert.equal(supportedNode('minimum', version), false);
  for (const version of ['v24.12.0', 'v24.99.1']) assert.equal(supportedNode('current', version), true);
  for (const version of ['v24.11.0', 'v25.0.0', 'v24.12.0-rc.1'])
    assert.equal(supportedNode('current', version), false);
});
test('Git preflight rejects missing or legacy Git on the selected PATH without skipping observer coverage', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ci-git-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const env = { ...process.env, PATH: temp };
  assert.throws(() => requireGitSupport(env), /require Git with --no-lazy-fetch support/);
  const marker = path.join(temp, 'args.json');
  fs.writeFileSync(
    path.join(temp, 'git'),
    `#!${process.execPath}\nconst fs=require('node:fs');
fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify(process.argv.slice(2)));
console.error('unknown option: --no-lazy-fetch');process.exit(129);\n`,
    { mode: 0o700 }
  );
  assert.throws(() => requireGitSupport(env), /require Git with --no-lazy-fetch support/);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), ['--no-lazy-fetch', 'version']);
  // Exercise the same restricted search the actual lane uses: its Git's directory, then the system's.
  const git = laneGit();
  assert.doesNotThrow(() =>
    requireGitSupport({ ...process.env, PATH: [path.dirname(git), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':') })
  );
});
test("the workflow's chosen Git (CH_CI_GIT) is the lane's Git, ahead of the system one; a relative path is refused", (t) => {
  const f = fixture(t);
  const marker = path.join(f.root, '..', 'git-calls');
  const chosen = path.join(f.root, '..', 'chosen git');
  // The Git that the chosen one stands in for: one with --no-lazy-fetch, as a lane's must be.
  const system = laneGit();
  fs.writeFileSync(
    chosen,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(marker)}\nexec ${JSON.stringify(system)} "$@"\n`,
    { mode: 0o700 }
  );
  assert.equal(runLane('current', f.fake, { ...f.env, CH_CI_GIT: chosen }, 'v24.12.0'), 0);
  // The capability check and the lane's clone both ran the chosen Git, and the checks' PATH finds it first.
  const used = fs.readFileSync(marker, 'utf8').split('\n');
  assert.ok(used.includes('--no-lazy-fetch') && used.includes('clone'), used.join(' '));
  const checks = f.calls()[1]!.env.PATH as string;
  assert.equal(checks.split(path.delimiter)[0], path.join(f.root, 'current/bin'));
  assert.match(fs.readFileSync(path.join(f.root, 'current/bin/git'), 'utf8'), /chosen git/);
  const relative = fixture(t);
  assert.notEqual(runLane('current', relative.fake, { ...relative.env, CH_CI_GIT: 'git' }, 'v24.12.0'), 0);
  assert.equal(relative.receipt().commands[0].state, 'pending');
});
test('actual lane driver uses a clean exact clone, frozen install, isolated tools/cache/store and all gates', (t) => {
  const f = fixture(t);
  assert.equal(runLane('current', f.fake, f.env, 'v24.12.0'), 0);
  const calls = f.calls();
  assert.deepEqual(
    calls.map((x) => x.args),
    [['install', '--frozen-lockfile'], ['check'], ['format:test'], ['test:integration']]
  );
  // Unit tests run six files at once, or one per core on a smaller runner (a hosted macOS runner has three).
  for (const call of calls) assert.equal(call.env.CH_TEST_CONCURRENCY, String(laneTestConcurrency()));
  assert.deepEqual([1, 3, 4, 6, 16, 0].map(laneTestConcurrency), [1, 3, 4, 6, 6, 1]);
  const scripts = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')).scripts;
  assert.match(scripts.test, / --test-concurrency="\$\{CH_TEST_CONCURRENCY:-6\}" /);
  // c#160: the lane has the selected Node's own npx beside its npm.
  const npx = path.join(f.root, 'current/bin/npx');
  assert.equal(
    execFileSync(npx, ['--version'], { encoding: 'utf8', env: { ...process.env, PATH: path.dirname(npx) } }).trim(),
    execFileSync(path.join(f.root, 'current/bin/npm'), ['--version'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: path.dirname(npx) },
    }).trim()
  );
  for (const call of calls) {
    assert.equal(call.cwd, path.join(f.root, 'current/source'));
    assert.equal(call.store, path.join(f.root, 'current/store'));
    assert.equal(call.env.PATH.split(path.delimiter)[0], path.join(f.root, 'current/bin'));
    for (const key of ['NPM_CONFIG_PREFIX', 'NPM_CONFIG_CACHE', 'NPM_CONFIG_USERCONFIG', 'XDG_STATE_HOME', 'TMPDIR'])
      assert.ok(call.env[key].startsWith(path.join(f.root, 'current') + path.sep));
  }
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(f.workspace, 'node_modules')), false);
  assert.equal(f.receipt().state, 'passed');
  assert.equal(f.receipt().sha, f.env.GITHUB_SHA);
  assert.throws(() => runLane('current', f.fake, f.env, 'v24.12.0'), /already attempted/);
});
test('a failed command leaves later coverage pending and cannot be reported as success', (t) => {
  const f = fixture(t, 'check');
  assert.equal(runLane('current', f.fake, f.env, 'v24.12.0'), 1);
  assert.deepEqual(
    f.calls().map((x) => x.args[0]),
    ['install', 'check']
  );
  const r = f.receipt();
  assert.equal(r.commands[1].exit, 7);
  assert.equal(r.commands[2].state, 'pending');
  assert.equal(report(f.env), 1);
});
test('tracked changes and stale checkout identities fail the lane', (t) => {
  const dirty = fixture(t, '', true);
  assert.equal(runLane('current', dirty.fake, dirty.env, 'v24.12.0'), 1);
  assert.equal(dirty.receipt().commands.at(-1).state, 'failed');
  assert.equal(dirty.git('status', '--porcelain'), '');
  const stale = fixture(t);
  assert.equal(runLane('current', stale.fake, { ...stale.env, GITHUB_SHA: '0'.repeat(40) }, 'v24.12.0'), 1);
  assert.match(stale.receipt().error, /selected SHA/);
});
test('partial, missing, stale or setup-failed receipts cannot inherit green; both distinct lanes are required', (t) => {
  const f = fixture(t);
  assert.equal(runLane('current', f.fake, f.env, 'v24.12.0'), 0);
  assert.equal(report(f.env), 1);
  // Synthetic minimum receipt tests aggregation; it is not a second real Node installation.
  const minimum = { ...f.receipt(), lane: 'minimum', node: 'v24.12.0' };
  f.write('minimum', minimum);
  assert.equal(report(f.env), 0);
  for (const change of [
    { sha: '0'.repeat(40) },
    { tree: '0'.repeat(40) },
    { attempt: '1' },
    { run: '124' },
    { os: 'other' },
    { lane: 'current' },
    { node: 'v25.0.0' },
    { state: 'running' },
    { commands: minimum.commands.slice(1) },
  ]) {
    f.write('minimum', { ...minimum, ...change });
    assert.equal(report(f.env), 1);
  }
  f.write('minimum', minimum);
  for (const outcomes of [
    'success,success,skipped',
    'success,failure,skipped',
    'cancelled,skipped,skipped',
    'success,success',
    '',
  ])
    assert.equal(report({ ...f.env, CH_CI_MINIMUM_OUTCOMES: outcomes }), 1);
});
test('a failed minimum lane does not contaminate a subsequent current lane or external files', (t) => {
  const f = fixture(t, 'check');
  assert.equal(runLane('minimum', f.fake, f.env, 'v24.12.0'), 1);
  assert.equal(f.receipt('minimum').commands[1].exit, 7);
  assert.match(f.receipt('minimum').error, /Required command failed: check/);
  const previous = JSON.stringify(f.receipt('minimum'));
  // Replace only this fixture executable with its success variant for the second independent lane.
  fs.writeFileSync(f.fake, fs.readFileSync(f.fake, 'utf8').replace('===\"check\"', '===\"never\"'));
  assert.equal(runLane('current', f.fake, f.env, 'v24.12.0'), 0);
  assert.equal(JSON.stringify(f.receipt('minimum')), previous);
  assert.equal(report({ ...f.env, CH_CI_MINIMUM_OUTCOMES: 'success,success,failure' }), 1);
  assert.equal(fs.readFileSync(path.join(f.workspace, 'tracked'), 'utf8'), 'unchanged');
});
test('real pinned pnpm runs package scripts with the lane wrapper and frozen offline fixture lock', (t) => {
  const f = fixture(t);
  const pnpm =
    process.env.npm_execpath && path.isAbsolute(process.env.npm_execpath)
      ? process.env.npm_execpath
      : execFileSync('sh', ['-c', 'command -v pnpm'], { encoding: 'utf8' }).trim();
  const scripts = Object.fromEntries(
    ['check', 'format:test', 'test:integration'].map((name) => [
      name,
      `node -e "require('node:fs').appendFileSync('../ran', process.argv[1]+'\\n')" ${name}`,
    ])
  );
  fs.writeFileSync(
    path.join(f.workspace, 'package.json'),
    JSON.stringify({ name: 'ci-offline-fixture', private: true, packageManager: 'pnpm@11.25.0', scripts })
  );
  const user = path.join(f.root, 'user-npmrc'),
    global = path.join(f.root, 'global-npmrc');
  fs.writeFileSync(user, '');
  fs.writeFileSync(global, '');
  const env = {
    ...ciGitEnvironment(),
    NPM_CONFIG_USERCONFIG: user,
    NPM_CONFIG_GLOBALCONFIG: global,
    PNPM_CONFIG_STORE_DIR: path.join(f.root, 'bootstrap-store'),
    XDG_DATA_HOME: path.join(f.root, 'bootstrap-data'),
    XDG_CACHE_HOME: path.join(f.root, 'bootstrap-cache'),
    XDG_CONFIG_HOME: path.join(f.root, 'bootstrap-config'),
  };
  execFileSync(pnpm, ['install', '--lockfile-only', '--ignore-scripts', '--offline'], {
    cwd: f.workspace,
    env,
    timeout: 30_000,
    stdio: 'pipe',
  });
  f.git('add', '.');
  f.git('commit', '-m', 'dependency-free real pnpm scripts');
  assert.equal(runLane('current', pnpm, { ...f.env, GITHUB_SHA: f.git('rev-parse', 'HEAD') }, 'v24.12.0'), 0);
  assert.equal(fs.readFileSync(path.join(f.root, 'current/ran'), 'utf8'), 'check\nformat:test\ntest:integration\n');
  assert.equal(f.receipt().pnpm, '11.25.0');
});
test('Git hook selection, signing and template settings cannot redirect fixture or lane writes', (t) => {
  const outer = fixture(t);
  const original = outer.git('rev-parse', 'HEAD');
  const config = path.join(outer.root, 'hostile-global');
  fs.writeFileSync(config, '[commit]\n gpgsign = true\n');
  const template = path.join(outer.root, 'template');
  fs.mkdirSync(path.join(template, 'hooks'), { recursive: true });
  const marker = path.join(outer.root, 'hook-ran');
  fs.writeFileSync(
    path.join(template, 'hooks/post-commit'),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'ran');\n`,
    { mode: 0o700 }
  );
  const hostile = {
    GIT_DIR: path.join(outer.workspace, '.git'),
    GIT_WORK_TREE: outer.workspace,
    GIT_INDEX_FILE: path.join(outer.workspace, '.git/index'),
    GIT_CONFIG_GLOBAL: config,
    GIT_TEMPLATE_DIR: template,
  };
  const previous = Object.fromEntries(Object.keys(hostile).map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, hostile);
    const inner = fixture(t);
    assert.equal(runLane('current', inner.fake, inner.env, 'v24.12.0'), 0);
    assert.equal(outer.git('rev-parse', 'HEAD'), original);
    assert.equal(outer.git('status', '--porcelain'), '');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

test('the release pipeline publishes by trusted publishing after the owner approves, with nothing broader', () => {
  const workflows = path.join(project, '.github/workflows');
  const release = fs.readFileSync(path.join(workflows, 'release.yml'), 'utf8');
  // A pushed tag starts exactly one pipeline: no other workflow listens for tags.
  assert.match(release, /\non:\n  push:\n    tags: \['v\*'\]\n  workflow_dispatch:\n/);
  for (const name of fs.readdirSync(workflows).filter((file) => file !== 'release.yml'))
    assert.doesNotMatch(fs.readFileSync(path.join(workflows, name), 'utf8'), /\btags:/, name);
  // No token or secret: OIDC only. No inputs or event text is expanded inside a script.
  assert.doesNotMatch(release, /secrets\.|NPM_TOKEN|_authToken|pull_request_target|cancel-in-progress: true/);
  for (const block of release.split(/\n\s+run: \|\n/).slice(1)) {
    const body = block.split(/\n\s{0,6}(?:- |\w+:)/)[0]!;
    assert.doesNotMatch(body, /\$\{\{/, 'a run script expands an expression');
  }
  assert.match(release, /\npermissions: \{\}\n/);
  assert.match(
    release,
    /\nconcurrency:\n  group: release-\$\{\{ github\.event_name \}\}\n  cancel-in-progress: false\n/
  );
  assert.match(release, /\n  pack:\n    name: pack\n    if: github\.repository == 'cozuya\/coldharvest-client'\n/);
  // Only the approved publish job may request an OIDC token, and only the release job may write contents.
  const jobs = release.split(/\n  (?=\w+:\n)/).slice(1);
  const job = (id: string) => jobs.find((text) => text.startsWith(id + ':\n'))!;
  assert.equal((release.match(/id-token: write/g) ?? []).length, 1);
  // A tagged release waits for approval in `npm`, the trusted publisher's environment; a dry run only in `npm-dry-run`.
  assert.match(
    job('publish'),
    /\n    environment: \$\{\{ needs\.pack\.outputs\.dry_run == 'true' && 'npm-dry-run' \|\| 'npm' \}\}\n    permissions:\n      id-token: write\n    steps:/
  );
  // npm receives the audited local file, and only while the tag still names the packed commit.
  assert.match(job('publish'), /tgz="\$PWD\/out\/coldharvest-\$VERSION\.tgz"/);
  assert.match(
    job('publish'),
    /git ls-remote "https:\/\/github\.com\/\$GITHUB_REPOSITORY\.git" "refs\/tags\/\$TAG" "refs\/tags\/\$TAG\^\{\}"/
  );
  assert.match(job('publish'), /if \[ "\$object" != "\$TAG_OBJECT" \] \|\| \[ "\$tagged" != "\$COMMIT" \]; then/);
  assert.match(job('publish'), /--tag "\$DIST_TAG" --provenance\n/);
  assert.match(release, /if \[ "\$EVENT" = push \] && \[ "\$commit" != "\$GITHUB_SHA" \]; then/);
  assert.equal((release.match(/contents: write/g) ?? []).length, 1);
  assert.match(job('release'), /\n    permissions:\n      contents: write\n/);
  // npm and the GitHub release wait for the Linux archives only (hosted macOS runners can be short of capacity); the
  // macOS archive is attached after the release, by the attaching workflow, with the commit the release names.
  assert.match(job('archives'), /\n      platforms: linux\n/);
  assert.match(job('publish'), /needs: \[pack, archives\]\n/);
  assert.match(job('release'), /needs: \[pack, archives, publish\]\n/);
  assert.match(job('release'), /for target in linux-x64 linux-arm64; do/);
  assert.match(job('release'), /Built from commit \$COMMIT\./);
  // The macOS archive is attached in a run of its own, so a wait for a macOS runner holds back no later release.
  assert.match(
    job('darwin'),
    /\n    needs: \[pack, release\]\n    runs-on: ubuntu-24\.04\n    timeout-minutes: 5\n    permissions:\n      actions: write\n/
  );
  assert.match(
    job('darwin'),
    /gh workflow run release-darwin\.yml --repo "\$GITHUB_REPOSITORY" --ref main -f tag="\$TAG"/
  );
  assert.equal((release.match(/actions: write/g) ?? []).length, 1);
  // A manual run is a dry run: it never publishes and never touches a release.
  assert.match(release, /if \[ "\$INPUT_DRY_RUN" != true \]; then/);
  assert.match(job('publish'), /--dry-run/);
  assert.match(job('release'), /if: needs\.pack\.outputs\.dry_run != 'true'/);
  // The tag is annotated, on main, names the packed version and carries the expected package checksum.
  assert.match(release, /git cat-file -t "refs\/tags\/\$TAG"/);
  assert.match(release, /git merge-base --is-ancestor "\$commit" refs\/remotes\/origin\/main/);
  assert.match(release, /sha256: \\\(\[0-9a-f\]\\\{64\\\}\\\)/);
  assert.match(release, /if \[ "\$sha256" != "\$EXPECTED" \]; then/);
});

test('every action a workflow uses is pinned to a commit', () => {
  const workflows = path.join(project, '.github/workflows');
  for (const name of fs.readdirSync(workflows)) {
    const text = fs.readFileSync(path.join(workflows, name), 'utf8');
    for (const m of text.matchAll(/\buses: (\S+)/g)) {
      if (m[1]!.startsWith('./.github/workflows/')) continue;
      assert.match(m[1]!, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${name}: ${m[1]}`);
    }
  }
});

test('the macOS archive is attached later only to a published release, with nothing else changed', () => {
  const workflows = path.join(project, '.github/workflows');
  const release = fs.readFileSync(path.join(workflows, 'release.yml'), 'utf8');
  const darwin = fs.readFileSync(path.join(workflows, 'release-darwin.yml'), 'utf8');
  // Started by the release pipeline or by hand, with no token or secret and no npm step; only the attaching job may
  // write contents.
  assert.match(darwin, /\non:\n  workflow_dispatch:\n    inputs:\n      tag:\n(?:.*\n){3}\npermissions: \{\}\n/);
  assert.doesNotMatch(darwin, /secrets\.|id-token|npm publish|NPM_TOKEN|cancel-in-progress: true/);
  assert.match(darwin, /\npermissions: \{\}\n/);
  assert.equal((darwin.match(/contents: write/g) ?? []).length, 1);
  assert.match(darwin, /\n  attach:\n(?:.*\n)*?    permissions:\n      contents: write\n/);
  for (const block of darwin.split(/\n\s+run: \|\n/).slice(1)) {
    const body = block.split(/\n\s{0,6}(?:- |\w+:)/)[0]!;
    assert.doesNotMatch(body, /\$\{\{/, 'a run script expands an expression');
  }
  // It builds the tagged commit's macOS archive and checks the release's archives before replacing SHA256SUMS.
  assert.match(darwin, /ref: \$\{\{ needs\.check\.outputs\.commit \}\}\n      platforms: darwin\n/);
  // Only a release whose notes name the tagged commit; its Linux archives are checked before the list is replaced.
  assert.match(darwin, /grep -qF "Built from commit \$commit\."/);
  assert.match(darwin, /sha256sum --strict -c SHA256SUMS\n            cp "\.\.\/built\/\$mac" \.\n/);
  assert.doesNotMatch(darwin, /sha256sum -c/);
  // The list is staged before SHA256SUMS is replaced, and a run without SHA256SUMS finishes from the staged one.
  assert.match(
    darwin,
    /--clobber SHA256SUMS\.next\n            cp SHA256SUMS\.next SHA256SUMS\n            gh release upload "\$TAG" --repo "\$GITHUB_REPOSITORY" --clobber SHA256SUMS\n/
  );
  assert.match(darwin, /elif has SHA256SUMS\.next; then\n/);
  // A failed read of the notes stops the job: the notes are edited only from a body read in full.
  assert.match(darwin, /body=\$\(gh release view "\$TAG" --repo "\$GITHUB_REPOSITORY" --json body --jq \.body\)\n/);
  assert.match(darwin, /tr -d '\\r'/);
  assert.doesNotMatch(darwin, /\|\| true\n\s+gh release edit/);
  // It removes exactly the line the release pipeline wrote.
  const line = (text: string) => /pending='([^']+)'/.exec(text)![1];
  assert.equal(line(darwin), line(release));
  assert.match(darwin, /grep -vxF "\$pending"/);
  // The archive workflow builds one platform group when called with one.
  const standalone = fs.readFileSync(path.join(workflows, 'standalone.yml'), 'utf8');
  assert.match(standalone, /runner: \$\{\{ inputs\.platforms == 'linux' && 'macos-15' \|\| 'none' \}\}/);
  assert.match(standalone, /runner: \$\{\{ inputs\.platforms == 'darwin' && 'ubuntu-24\.04' \|\| 'none' \}\}/);
  assert.match(standalone, /runner: \$\{\{ inputs\.platforms == 'darwin' && 'ubuntu-24\.04-arm' \|\| 'none' \}\}/);
  // The macOS archive job also runs the open-PDF reader's test, which its name pattern must still select.
  const pattern =
    /- if: runner\.os == 'macOS'\n        run: node --import \.\/test\/helpers\/real-tmpdir\.mjs --test --test-name-pattern '([^']+)' test\/novelty-pdf\.test\.mts\n/.exec(
      standalone
    )?.[1];
  assert.ok(pattern);
  assert.equal(
    (
      fs
        .readFileSync(path.join(project, 'test/novelty-pdf.test.mts'), 'utf8')
        .match(new RegExp(`\\ntest\\('[^'\\n]*${pattern}`, 'g')) ?? []
    ).length,
    1
  );
});
