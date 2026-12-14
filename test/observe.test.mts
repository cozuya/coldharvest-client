import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { observe, observeCi, verifyIdentity, type CiSpec, type IdentitySpec, type Get } from '../scripts/observe.mts';
import { CONTRACT_SOURCE } from '../src/service/contracts.ts';
import { DEFAULT_BYTES, DEFAULT_LINES, headIdentity } from '../scripts/evidence.mts';
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const commit = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const ciSpec: CiSpec = {
  repository: 'owner/client',
  runId: 123,
  workflow: '.github/workflows/ci.yml',
  branch: 'main',
  event: 'push',
  runners: ['linux', 'mac'],
  jobs: [{ name: 'check', steps: ['minimum Node', 'current Node'] }],
};
function run(overrides: Record<string, unknown> = {}) {
  return {
    id: 123,
    run_attempt: 1,
    head_sha: commit,
    head_branch: 'main',
    head_commit: { id: commit, tree_id: tree },
    repository: { full_name: 'owner/client' },
    path: '.github/workflows/ci.yml',
    event: 'push',
    html_url: 'https://github.com/owner/client/actions/runs/123',
    status: 'completed',
    conclusion: 'success',
    ...overrides,
  };
}
function job(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    run_id: 123,
    run_attempt: 1,
    head_sha: commit,
    name: 'check',
    status: 'completed',
    conclusion: 'success',
    runner_name: 'linux',
    labels: ['self-hosted', 'Linux'],
    steps: ['minimum Node', 'current Node'].map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    ...overrides,
  };
}
function responses(values: unknown[]): Get {
  let i = 0;
  return async (endpoint) => {
    assert.match(
      endpoint,
      /^repos\/owner\/client\/actions\/runs\/123(?:\/attempts\/\d+\/jobs\?per_page=100&page=\d+)?$/
    );
    assert.ok(i < values.length, 'unexpected API request');
    const value = values[i++];
    if (value instanceof Error) throw value;
    return value;
  };
}
function ci(jobs: unknown[] = [job()], before = run(), after = before) {
  return observeCi(ciSpec, { commit, tree }, responses([before, { total_count: jobs.length, jobs }, after]));
}
function hash(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex');
}
function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-observe-'));
  fs.chmodSync(directory, 0o700);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'source');
  fs.mkdirSync(root);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TEMPLATE_DIR: path.join(directory, 'templates'),
  };
  fs.mkdirSync(env.GIT_TEMPLATE_DIR);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        root,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
  git('init', '-b', 'main');
  fs.mkdirSync(path.join(root, 'vendor'));
  fs.copyFileSync(path.join(project, CONTRACT_SOURCE.artifact), path.join(root, CONTRACT_SOURCE.artifact));
  fs.copyFileSync(
    path.join(project, 'vendor', 'contracts-source.json'),
    path.join(root, 'vendor', 'contracts-source.json')
  );
  fs.copyFileSync(path.join(project, 'package.json'), path.join(root, 'package.json'));
  git('add', '.');
  git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'fixture'), 'current source\n');
  git('add', '.');
  git('commit', '-m', 'source');
  const spec: IdentitySpec = {
    root,
    commit: git('rev-parse', 'HEAD'),
    tree: git('rev-parse', 'HEAD^{tree}'),
    base,
    contractSha256: CONTRACT_SOURCE.sha256,
  };
  function blob(name: string, value: string) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, value);
    return { path: file, sha256: hash(value) };
  }
  const tarball = blob('package.tgz', 'synthetic archive bytes; hash-binding fixture only');
  const manifest = blob(
    'manifest.json',
    JSON.stringify({ sha256: tarball.sha256, hashes: { [CONTRACT_SOURCE.artifact]: CONTRACT_SOURCE.sha256 } })
  );
  const report = blob('report.md', 'synthetic complete review');
  const log = blob('qualification.log', 'synthetic qualification log');
  const record = {
    status: 'passed',
    exitCode: 0,
    liveProviderCalls: 0,
    client: { commit: spec.commit, tree: spec.tree, clean: true },
    review: { originalBase: base, reviewersComplete: 4, report: report.path, reportSha256: report.sha256 },
    package: { sha256: tarball.sha256, manifestSha256: manifest.sha256, allFileHashesVerified: true },
    log: log.path,
    logSha256: log.sha256,
  };
  return { directory, root, git, spec, blob, tarball, manifest, record, report, log };
}
test('identity binds clean HEAD, tree, ancestor and contract; supplied records are not new qualification', (t) => {
  const f = fixture(t);
  assert.equal(verifyIdentity(f.spec).qualification, 'not-supplied');
  const artifacts = { tarball: f.tarball, manifest: f.manifest };
  assert.equal(verifyIdentity({ ...f.spec, artifacts }).qualification, 'not-supplied');
  const qualification = f.blob('qualification.json', JSON.stringify(f.record));
  const result = verifyIdentity({ ...f.spec, artifacts, qualification });
  assert.equal(result.qualification, 'bound-passed-record');
  assert.equal(result.qualificationSha256, qualification.sha256);
  assert.equal(result.commit, f.spec.commit);
  assert.equal(result.tree, f.spec.tree);
  assert.equal(result.base, f.spec.base);
  assert.equal(result.packageSha256, f.tarball.sha256);
  assert.equal(f.git('status', '--porcelain'), '');
});
test('source mismatches, dirty files, unknown ancestry, nested roots and changed contract fail closed', (t) => {
  const f = fixture(t);
  for (const [change, pattern] of [
    [{ commit: f.spec.base }, /source-commit-mismatch/],
    [{ tree: '0'.repeat(40) }, /source-tree-mismatch/],
    [{ base: '0'.repeat(40) }, /base-not-ancestor/],
    [{ root: path.join(f.root, 'vendor') }, /not-checkout-root/],
    [{ contractSha256: '0'.repeat(64) }, /contract-pin-mismatch/],
  ] as const)
    assert.throws(() => verifyIdentity({ ...f.spec, ...change }), pattern);
  fs.writeFileSync(path.join(f.root, 'untracked'), 'dirty');
  assert.throws(() => verifyIdentity(f.spec), /source-dirty/);
  fs.unlinkSync(path.join(f.root, 'untracked'));
  fs.writeFileSync(path.join(f.root, CONTRACT_SOURCE.artifact), 'different artifact');
  f.git('add', '.');
  f.git('commit', '-m', 'alter contract');
  assert.throws(
    () => verifyIdentity({ ...f.spec, commit: f.git('rev-parse', 'HEAD'), tree: f.git('rev-parse', 'HEAD^{tree}') }),
    /pinned backend contract/
  );
});
test('artifact hashes and every qualification source/package/report/log binding are checked', (t) => {
  const f = fixture(t);
  const artifacts = { tarball: f.tarball, manifest: f.manifest };
  const qualified = (record: unknown) => ({
    ...f.spec,
    artifacts,
    qualification: f.blob('qualification.json', JSON.stringify(record)),
  });
  assert.throws(
    () => verifyIdentity({ ...f.spec, artifacts: { ...artifacts, tarball: { ...f.tarball, sha256: '0'.repeat(64) } } }),
    /artifact-hash-mismatch/
  );
  for (const record of [
    { ...f.record, client: { ...f.record.client, commit: f.spec.base } },
    { ...f.record, client: { ...f.record.client, tree: '0'.repeat(40) } },
    { ...f.record, review: { ...f.record.review, originalBase: f.spec.commit } },
  ])
    assert.throws(() => verifyIdentity(qualified(record)), /qualification-source-binding-mismatch/);
  assert.throws(
    () => verifyIdentity(qualified({ ...f.record, package: { ...f.record.package, manifestSha256: '0'.repeat(64) } })),
    /qualification-package-binding-mismatch/
  );
  for (const change of [
    { status: 'failed' },
    { exitCode: 1 },
    { liveProviderCalls: 1 },
    { client: { ...f.record.client, clean: false } },
    { review: { ...f.record.review, reviewersComplete: 3 } },
  ])
    assert.throws(() => verifyIdentity(qualified({ ...f.record, ...change })), /invalid-passed-qualification-record/);
  const valid = qualified(f.record);
  assert.throws(
    () => verifyIdentity({ ...f.spec, qualification: valid.qualification }),
    /qualification-needs-package-bindings/
  );
  fs.appendFileSync(f.report.path, 'changed');
  assert.throws(() => verifyIdentity(valid), /artifact-hash-mismatch/);
  fs.writeFileSync(f.report.path, 'synthetic complete review');
  fs.appendFileSync(f.log.path, 'changed');
  assert.throws(() => verifyIdentity(valid), /artifact-hash-mismatch/);
});
test('manifest source-contract and archive digest must agree with approved bytes', (t) => {
  const f = fixture(t);
  for (const [manifest, pattern] of [
    [
      { sha256: '0'.repeat(64), hashes: { [CONTRACT_SOURCE.artifact]: CONTRACT_SOURCE.sha256 } },
      /manifest-package-binding/,
    ],
    [{ sha256: f.tarball.sha256, hashes: {} }, /manifest-contract-binding/],
  ] as const)
    assert.throws(
      () =>
        verifyIdentity({
          ...f.spec,
          artifacts: { tarball: f.tarball, manifest: f.blob('bad-manifest.json', JSON.stringify(manifest)) },
        }),
      pattern
    );
});
test('same-tree new commit cannot inherit a receipt for the previous commit', (t) => {
  const f = fixture(t);
  const qualification = f.blob('qualification.json', JSON.stringify(f.record));
  f.git('commit', '--allow-empty', '-m', 'same tree, different commit');
  assert.equal(f.git('rev-parse', 'HEAD^{tree}'), f.spec.tree);
  assert.throws(
    () =>
      verifyIdentity({
        ...f.spec,
        commit: f.git('rev-parse', 'HEAD'),
        artifacts: { tarball: f.tarball, manifest: f.manifest },
        qualification,
      }),
    /qualification-source-binding-mismatch/
  );
});
test('CI distinguishes queue, progress, completion, failure, cancellation and skips', async () => {
  assert.equal((await ci()).state, 'success');
  for (const state of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
    const result = await ci([], run({ status: state, conclusion: null }));
    assert.equal(result.state, state);
    assert.equal(result.runStatus, state);
  }
  for (const [conclusion, state] of [
    ['failure', 'failed'],
    ['timed_out', 'failed'],
    ['cancelled', 'cancelled'],
    ['skipped', 'skipped'],
    [null, 'failed'],
  ]) {
    assert.equal((await ci([], run({ conclusion }))).state, state);
  }
});
test('overall success cannot hide missing, duplicate, skipped or incomplete jobs/required steps', async () => {
  for (const [jobs, reason] of [
    [[], 'missing-required-job'],
    [[job(), job({ id: 2 })], 'ambiguous-required-job'],
    [[job({ status: 'in_progress', conclusion: null })], 'job-not-successful'],
    [[job({ conclusion: 'skipped' })], 'job-skipped'],
    [[job({ steps: [] })], 'missing-required-step'],
    [
      [
        job({
          steps: [
            { name: 'minimum Node', status: 'completed', conclusion: 'success' },
            { name: 'current Node', status: 'completed', conclusion: 'skipped' },
          ],
        }),
      ],
      'required-step-skipped',
    ],
    [
      [
        job({
          steps: [
            { name: 'minimum Node', status: 'completed', conclusion: 'success' },
            { name: 'minimum Node', status: 'completed', conclusion: 'success' },
          ],
        }),
      ],
      'ambiguous-required-step',
    ],
    [[job({ runner_name: 'hosted', labels: ['ubuntu'] })], 'unexpected-or-unassigned-runner'],
    [[job(), job({ id: 2, name: 'extra', conclusion: 'failure' })], 'job-not-successful'],
  ] as const) {
    const result = await ci([...jobs]);
    assert.equal(result.state, 'incomplete', reason);
    assert.ok(result.reasons.includes(reason), reason);
  }
});
test('stale repository, source, tree, workflow, branch, event and job attempt are rejected', async () => {
  for (const overrides of [
    { id: 124 },
    { repository: { full_name: 'other/client' } },
    { head_sha: 'c'.repeat(40) },
    { head_commit: { id: commit, tree_id: 'c'.repeat(40) } },
    { path: '.github/workflows/other.yml' },
    { head_branch: 'other' },
    { event: 'pull_request' },
  ])
    assert.equal((await ci([job()], run(overrides))).state, 'stale');
  assert.equal((await ci([job({ run_attempt: 2 })])).state, 'stale');
  assert.equal((await ci([job({ head_sha: 'c'.repeat(40) })])).state, 'stale');
});
test('raced reruns/status changes never inherit prior green; retry observes latest exact attempt', async () => {
  for (const after of [run({ run_attempt: 2 }), run({ status: 'in_progress', conclusion: null })]) {
    const result = await ci([job()], run(), after);
    assert.equal(result.state, 'changed-during-observation');
    assert.equal(result.attempt, 1);
    assert.equal(result.latestAttempt, after.run_attempt);
  }
  const endpoints: string[] = [];
  const result = await observeCi(ciSpec, { commit, tree }, async (endpoint) => {
    endpoints.push(endpoint);
    return endpoint.includes('/jobs?') ? { total_count: 1, jobs: [job({ run_attempt: 2 })] } : run({ run_attempt: 2 });
  });
  assert.equal(result.state, 'success');
  assert.equal(result.attempt, 2);
  assert.ok(endpoints[1]!.includes('/attempts/2/jobs?'));
  const partial = await observeCi(
    { ...ciSpec, jobs: [...ciSpec.jobs, { name: 'other required job', steps: ['checks'] }] },
    { commit, tree },
    responses([run({ run_attempt: 2 }), { total_count: 1, jobs: [job({ run_attempt: 2 })] }, run({ run_attempt: 2 })])
  );
  assert.equal(partial.state, 'incomplete');
  assert.ok(partial.reasons.includes('missing-required-job'));
});
test('pagination requires stable counts, unique IDs, all pages and exact attempt on every job', async () => {
  const jobs = Array.from({ length: 100 }, (_, i) => job({ id: i + 1, name: i ? `extra-${i}` : 'check' }));
  const good = await observeCi(
    ciSpec,
    { commit, tree },
    responses([run(), { total_count: 101, jobs }, { total_count: 101, jobs: [job({ id: 101, name: 'last' })] }, run()])
  );
  assert.equal(good.state, 'success');
  assert.equal(good.jobs.length, 101);
  for (const page of [
    { total_count: 102, jobs: [] },
    { total_count: 101, jobs: [] },
    { total_count: 101, jobs: [job()] },
  ]) {
    const result = await observeCi(ciSpec, { commit, tree }, responses([run(), { total_count: 101, jobs }, page]));
    assert.equal(result.state, 'unavailable');
  }
});
test('transient and malformed API responses retain partial observations without inventing green', async () => {
  const result = await observeCi(ciSpec, { commit, tree }, responses([run(), new Error('secret diagnostic')]));
  assert.equal(result.state, 'unavailable');
  assert.equal(result.attempt, 1);
  assert.deepEqual(result.reasons, ['api-unavailable']);
  for (const bad of [{}, { total_count: 1, jobs: [job({ id: Number.MAX_SAFE_INTEGER + 1 })] }])
    assert.equal((await observeCi(ciSpec, { commit, tree }, responses([run(), bad]))).state, 'unavailable');
  assert.equal((await ci()).state, 'success');
});
test('durable bounded receipts distinguish identity-only from CI, and fresh observations preserve interrupted evidence', async (t) => {
  const f = fixture(t);
  const specFile = f.blob('spec.json', JSON.stringify({ source: f.spec })).path;
  const interrupted = path.join(f.directory, 'observation-interrupted');
  fs.mkdirSync(interrupted);
  fs.writeFileSync(path.join(interrupted, 'started.json'), '{"state":"observing"}');
  const first = await observe(specFile, f.directory);
  assert.equal(first.code, 0);
  const record = JSON.parse(fs.readFileSync(first.receipt, 'utf8'));
  assert.equal(record.summary.state, 'identity-verified');
  assert.equal(record.ci, null);
  assert.equal(record.summary.qualification, 'not-supplied');
  assert.ok(Buffer.byteLength(first.view) <= DEFAULT_BYTES);
  assert.ok(first.view.trimEnd().split('\n').length <= DEFAULT_LINES);
  assert.equal(fs.statSync(first.receipt).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(first.receipt)).mode & 0o777, 0o700);
  const second = await observe(specFile, f.directory);
  assert.notEqual(first.receipt, second.receipt);
  assert.ok(fs.existsSync(path.join(interrupted, 'started.json')));
  assert.ok(!fs.existsSync(path.join(interrupted, 'receipt.json')));
});
test('source changes during network observation invalidate CI success and write a failure receipt', async (t) => {
  const f = fixture(t);
  const specFile = f.blob('spec.json', JSON.stringify({ source: f.spec, ci: ciSpec })).path;
  const get: Get = async (endpoint) => {
    fs.writeFileSync(path.join(f.root, 'new-dirty'), 'changed while observing');
    return endpoint.includes('/jobs?')
      ? { total_count: 1, jobs: [job({ head_sha: f.spec.commit })] }
      : run({ head_sha: f.spec.commit, head_commit: { id: f.spec.commit, tree_id: f.spec.tree } });
  };
  const result = await observe(specFile, f.directory, get);
  assert.equal(result.code, 1);
  const record = JSON.parse(fs.readFileSync(result.receipt, 'utf8'));
  assert.equal(record.summary.state, 'unavailable');
  assert.equal(record.summary.reason, 'source-dirty');
  assert.equal(record.ci.state, 'success');
});
test('CLI makes only GET requests, retains raw errors and hashes, and returns nonzero on API failure', (t) => {
  const f = fixture(t);
  const bin = path.join(f.directory, 'bin');
  fs.mkdirSync(bin);
  const gh = path.join(bin, 'gh');
  fs.writeFileSync(
    gh,
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.OBSERVED_ARGS, JSON.stringify(process.argv.slice(2))); process.stdout.write('{"message":"unavailable"}'); process.stderr.write('secret diagnostic token=hidden\\n'); process.exit(7);\n`,
    { mode: 0o755 }
  );
  const specFile = f.blob('spec.json', JSON.stringify({ source: f.spec, ci: ciSpec })).path;
  const argsFile = path.join(f.directory, 'args.json');
  const result = spawnSync(
    process.execPath,
    [path.join(project, 'scripts/observe.mts'), '--spec', specFile, '--run-dir', f.directory],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, OBSERVED_ARGS: argsFile },
    }
  );
  assert.equal(result.status, 1, result.stderr);
  assert.ok(!result.stdout.includes('hidden'));
  assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), [
    'api',
    '--hostname',
    'github.com',
    '--method',
    'GET',
    'repos/owner/client/actions/runs/123',
  ]);
  const directory = path.join(
    f.directory,
    fs.readdirSync(f.directory).find((name) => name.startsWith('observation-'))!
  );
  const record = JSON.parse(fs.readFileSync(path.join(directory, 'receipt.json'), 'utf8'));
  assert.equal(record.summary.reason, 'api-command-failed');
  const outcome = JSON.parse(fs.readFileSync(path.join(directory, 'api-1.outcome.json'), 'utf8'));
  assert.equal(outcome.exit, 7);
  assert.equal(outcome.stderrSha256, hash(fs.readFileSync(outcome.stderr)));
  assert.equal(fs.readFileSync(outcome.stderr, 'utf8'), 'secret diagnostic token=hidden\n');
});
test('exact identity rejects source hidden by assume-unchanged or skip-worktree', (t) => {
  const f = fixture(t);
  const file = path.join(f.root, 'fixture');
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    f.git('update-index', `--${flag}`, 'fixture');
    fs.writeFileSync(file, 'hidden change\n');
    assert.equal(f.git('status', '--porcelain'), '', 'the incident must actually be hidden from status');
    assert.throws(() => verifyIdentity(f.spec), /source-index-hides-files/);
    assert.equal(headIdentity(f.root).dirty, true);
    assert.equal(headIdentity(path.join(f.root, 'vendor')).dirty, true);
    fs.writeFileSync(file, 'current source\n');
    f.git('update-index', `--no-${flag}`, 'fixture');
  }
  assert.equal(verifyIdentity(f.spec).clean, true);
});
test('CLI provenance ignores inherited Git repository, index and replacement overrides', (t) => {
  const f = fixture(t);
  const specFile = f.blob('spec.json', JSON.stringify({ source: f.spec })).path;
  const toolHead = execFileSync('git', ['-C', project, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  for (const gitDir of [path.join(f.root, '.git'), path.join(f.directory, 'absent-git')]) {
    const result = spawnSync(
      process.execPath,
      [path.join(project, 'scripts/observe.mts'), '--spec', specFile, '--run-dir', f.directory],
      {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          GIT_DIR: gitDir,
          GIT_WORK_TREE: f.root,
          GIT_INDEX_FILE: path.join(f.directory, 'absent-index'),
          GIT_REPLACE_REF_BASE: 'refs/other/',
        },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`HEAD=${toolHead};`));
    assert.match(result.stdout, new RegExp(f.spec.commit));
  }
});

test('local grafts cannot fabricate the approved base ancestry', (t) => {
  const f = fixture(t);
  const unrelated = f.git('commit-tree', f.spec.tree, '-m', 'unrelated root');
  assert.throws(() => verifyIdentity({ ...f.spec, base: unrelated }), /base-not-ancestor/);
  fs.mkdirSync(path.join(f.root, '.git/info'), { recursive: true });
  fs.writeFileSync(path.join(f.root, '.git/info/grafts'), `${f.spec.commit} ${unrelated}\n`);
  assert.throws(() => verifyIdentity({ ...f.spec, base: unrelated }), /source-grafts/);
});
test('missing promisor objects cannot launch even a local remote helper during verification', (t) => {
  const f = fixture(t);
  const marker = path.join(f.directory, 'remote-was-called');
  const bin = path.join(f.directory, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'git-remote-observefixture'),
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, 'called\\n'); process.exit(1);\n`,
    { mode: 0o755 }
  );
  f.git('config', 'remote.origin.url', 'observefixture::unused');
  f.git('config', 'remote.origin.promisor', 'true');
  f.git('config', 'remote.origin.partialclonefilter', 'blob:none');
  f.git('config', 'protocol.observefixture.allow', 'always');
  const priorPath = process.env.PATH;
  const priorLazy = process.env.GIT_NO_LAZY_FETCH;
  try {
    process.env.PATH = `${bin}${path.delimiter}${priorPath}`;
    process.env.GIT_NO_LAZY_FETCH = '1';
    const missing = '1'.repeat(40);
    const control = spawnSync('git', ['-C', f.root, 'cat-file', '-e', missing], {
      env: { ...process.env, GIT_NO_LAZY_FETCH: '0' },
      timeout: 10_000,
      stdio: 'pipe',
    });
    assert.notEqual(control.status, 0);
    assert.ok(fs.existsSync(marker), 'the synthetic promisor must really attempt a fetch');
    fs.unlinkSync(marker);
    assert.throws(() => verifyIdentity({ ...f.spec, base: missing }), /base-not-ancestor-or-unavailable/);
    assert.equal(fs.existsSync(marker), false, 'verification must not invoke the remote helper');
  } finally {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
    if (priorLazy === undefined) delete process.env.GIT_NO_LAZY_FETCH;
    else process.env.GIT_NO_LAZY_FETCH = priorLazy;
  }
});
test('legacy Git still captures bounded evidence while the observer requires no-lazy-fetch support', (t) => {
  const f = fixture(t);
  const actualGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(f.directory, 'legacy-bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!${process.execPath}\nconst args=process.argv.slice(2); if(args.includes('--no-lazy-fetch')) { process.stderr.write('unknown option: --no-lazy-fetch\\n'); process.exit(129); } const r=require('node:child_process').spawnSync(${JSON.stringify(actualGit)},args,{stdio:'inherit'}); process.exit(r.status ?? 1);\n`,
    { mode: 0o755 }
  );
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const input = f.blob('input.json', '{"state":"recorded"}').path;
  const capture = spawnSync(
    process.execPath,
    [
      path.join(project, 'scripts/evidence.mts'),
      '--input',
      input,
      '--run-dir',
      f.directory,
      '--kind',
      'json',
      '--field',
      '/state',
      '--exit-code',
      '0',
    ],
    { cwd: f.root, env, encoding: 'utf8', timeout: 30_000 }
  );
  assert.equal(capture.status, 0, capture.stderr);
  assert.match(capture.stdout, /selection=complete/);
  assert.match(capture.stdout, new RegExp(f.spec.commit));
  const spec = f.blob('spec.json', JSON.stringify({ source: f.spec })).path;
  const observation = spawnSync(
    process.execPath,
    [path.join(project, 'scripts/observe.mts'), '--spec', spec, '--run-dir', f.directory],
    { env, encoding: 'utf8', timeout: 30_000 }
  );
  assert.equal(observation.status, 1, 'the observer must fail closed without its required Git capability');
});

test('a GitHub-hosted job is allowed by its image label; a self-hosted runner only by its name', async () => {
  const hosted = { ...ciSpec, runners: ['ubuntu-24.04', 'macos-15'] };
  const observe = (jobs: unknown[]) =>
    observeCi(hosted, { commit, tree }, responses([run(), { total_count: jobs.length, jobs }, run()]));
  const image = (label: string, overrides: Record<string, unknown> = {}) =>
    job({ runner_name: 'GitHub Actions 7', labels: [label], ...overrides });
  assert.equal((await observe([image('ubuntu-24.04')])).state, 'success');
  assert.equal((await observe([image('macos-15')])).state, 'success');
  for (const jobs of [
    [image('ubuntu-22.04')],
    // A self-hosted runner carrying a hosted image's label is not that image.
    [image('ubuntu-24.04', { labels: ['self-hosted', 'ubuntu-24.04'], runner_name: 'box' })],
    // Not yet assigned to a runner.
    [image('ubuntu-24.04', { runner_name: null })],
  ]) {
    const observed = await observe(jobs);
    assert.equal(observed.state, 'incomplete');
    assert.deepEqual(observed.reasons, ['unexpected-or-unassigned-runner']);
  }
});
