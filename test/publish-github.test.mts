import assert from 'node:assert/strict';
import { execFile as execFileCallback, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import { connectPublicationGitHub, publicationSlugError } from '../src/launch/publish/github.ts';
import { recoverConfirmedPublications } from '../src/launch/publish/recovery.ts';
import type { PublicationPackage } from '../src/launch/publish/package.ts';
import { validatePublicationPackage, type CheckedPublicationPackage } from '../src/launch/publish/validation.ts';

const execFile = promisify(execFileCallback);
const scriptVersion = spawnSync('script', ['--version'], { encoding: 'utf8' });
const noUtilLinuxPty = scriptVersion.status !== 0 || !scriptVersion.stdout.includes('util-linux');
const fixtureGh = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(args) + '\\n');
const fail = (message) => { console.error(message); process.exit(1); };
if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.FIXTURE_CASE === 'logged-out' || process.env.GH_TOKEN || process.env.GITHUB_TOKEN)
    fail('synthetic auth diagnostic');
  if (process.env.FIXTURE_CASE === 'auth-delay') {
    setTimeout(() => process.exit(0), 800);
    return;
  }
  if (process.env.FIXTURE_CASE === 'old-gh' || process.env.FIXTURE_CASE === 'old-no-token') {
    if (args.includes('--active')) fail('unknown flag: --active');
    fail('inactive account failed');
  }
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'token') {
  if (process.env.FIXTURE_CASE === 'old-no-token') fail('unknown command "token" for "gh auth"');
  console.log('synthetic-token');
  process.exit(0);
}
if (process.env.GH_TOKEN !== 'synthetic-token') fail('unexpected auth');
if (args[0] === 'api' && args[1] === 'user') {
  if (args.includes('--include')) {
    console.log('HTTP/2.0 200 OK');
    if (process.env.FIXTURE_CASE !== 'unadvertised') console.log('X-OAuth-Scopes: ' + (process.env.FIXTURE_CASE === 'public-only' ? 'public_repo' : 'repo'));
    console.log('');
  }
  console.log(JSON.stringify({
    id: 123,
    login: process.env.FIXTURE_CASE === 'managed' ? 'sample_author' : 'sample-author',
    name: process.env.FIXTURE_CASE === 'no-profile' ? null :
      process.env.FIXTURE_CASE === 'managed' ? "'" :
      process.env.FIXTURE_CASE === 'protected-author' ? 'synthetic-protected-author' : 'Ada Researcher',
    email: process.env.FIXTURE_CASE === 'no-profile' ? null :
      process.env.FIXTURE_CASE === 'protected-email' ? 'synthetic-protected-author@example.test' : 'author@example.test',
  }));
  process.exit(0);
}
if (args[0] === 'api' && args[1]?.endsWith('/actions/permissions')) {
  if (!args.includes('PUT') || !args.includes('enabled=false') || !args.includes('-F'))
    fail('unexpected Actions permission update');
  if (process.env.FIXTURE_CASE === 'disable-actions-fails') fail('synthetic GitHub diagnostic');
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'repositories/423') {
  const records = fs.readFileSync(process.env.FIXTURE_LOG, 'utf8').trim().split('\\n').map(row => JSON.parse(row));
  const created = records.findLast(row => row.includes('user/repos'));
  const slug = created.find(arg => arg.startsWith('name=')).slice(5);
  const finalRead = records.filter(row => row.includes('repositories/423')).length > 1;
  if ((process.env.FIXTURE_CASE === 'actions-identity-unavailable' && !finalRead) || process.env.FIXTURE_CASE === 'unreadable-id' || (process.env.FIXTURE_CASE === 'lost-before-push' && finalRead)) fail('synthetic lookup unavailable');
  if (process.env.FIXTURE_CASE === 'malformed-id') { console.log('{}'); process.exit(0); }
  console.log(JSON.stringify({
    id: 423, node_id: 'node-423', html_url: 'https://github.com/sample-author/' + slug,
    owner: {id: process.env.FIXTURE_CASE === 'transferred-before-push' ? 999 : 123},
    private: process.env.FIXTURE_CASE !== 'visible-before-push', topics: []
  }));
  process.exit(0);
}
if (args[0] === 'api' && args[1]?.startsWith('repos/sample-author/recovered')) {
  const repo = 'repos/sample-author/recovered';
  const tip = 'b'.repeat(40);
  const original = 'a'.repeat(40);
  const result = args[1] === repo
    ? { id: 423, owner: { id: 123 }, html_url: 'https://github.com/sample-author/recovered' }
    : args[1] === repo + '/git/ref/heads/main'
      ? { ref: 'refs/heads/main', object: { sha: tip } }
      : args[1] === repo + '/compare/' + original + '...' + tip
        ? { status: process.env.FIXTURE_CASE === 'replaced-head' ? 'diverged' : 'ahead',
            merge_base_commit: { sha: original } }
        : null;
  if (!result) fail('unexpected recovery read');
  console.log(JSON.stringify(result));
  process.exit(0);
}
if (args[0] !== 'api' || args[1] !== 'user/repos' || !args.includes('private=true') ||
    !args.includes('auto_init=false') || !args.includes('POST')) fail('unexpected repository creation');
if (process.env.FIXTURE_CASE === 'response-lost') {
  const dir = fs.readdirSync(process.env.FIXTURE_ROOT).find(name => name.startsWith('publication-git-'));
  const intent = JSON.parse(fs.readFileSync(require('node:path').join(process.env.FIXTURE_ROOT, dir, 'publication-intent.json')));
  const history = fs.readFileSync(require('node:path').join(process.env.FIXTURE_ROOT, dir, 'publication-history.json'), 'utf8');
  fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(['seen-history', history]) + '\\n');
  fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(['seen-intent', intent.repo, intent.commit]) + '\\n');
  fail('synthetic network interruption after create');
}
const slug = args.find(arg => arg.startsWith('name=')).slice(5);
function response(status, payload) {
  process.stdout.write('HTTP/2.0 ' + status + '\\r\\nContent-Type: application/json\\r\\n\\r\\n' + JSON.stringify(payload));
  if (status >= 400) process.exitCode = 1;
}
if (slug === 'taken' || slug === 'invalid') {
  response(422, { errors: [{resource: 'Repository', field: 'name', code: 'custom',
    message: slug === 'taken' ? 'name already exists on this account' : 'name is invalid'}] });
} else {
  const owner = process.env.FIXTURE_CASE === 'foreign' ? 'other-owner' : 'sample-author';
  const privateRepo = process.env.FIXTURE_CASE !== 'public';
  const confirm = () => response(201, {
    id: 423,
    html_url: 'https://github.com/' + owner + '/' + slug,
    owner: {id: owner === 'sample-author' ? 123 : 321},
    private: privateRepo, visibility: privateRepo ? 'private' : 'public',
    created_at: '2026-11-19T11:22:33Z',
  });
  if (process.env.FIXTURE_CASE === 'tty-create') {
    fs.writeFileSync(process.env.FIXTURE_MARKER, '');
    setTimeout(confirm, 600);
  } else confirm();
}
`;

async function fixture(t: import('node:test').TestContext, scenario?: string) {
  const root = await mkdtemp(join(tmpdir(), 'publish-github-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const pkg = join(root, 'package');
  const log = join(root, 'gh.log');
  await mkdir(bin);
  await mkdir(pkg);
  await mkdir(join(pkg, 'original'));
  await writeFile(join(bin, 'gh'), fixtureGh, { mode: 0o700 });
  const contents: [string, string | Buffer][] = [
    ['.gitattributes', '* text eol=lf\n'],
    ['.gitignore', 'original/\n'],
    ['original/raw.txt', 'source\r\nbytes\r\n'],
    ['verify.sh', '#!/bin/sh\ntrue\n'],
    ['a,b.txt', 'Git path with comma\n'],
  ];
  if (scenario === 'oversize')
    contents.push(['large.txt', Buffer.alloc(100 * 1024 * 1024 + 1, 'synthetic public research log.\n')]);
  const files = await Promise.all(
    contents.map(async ([path, content]) => {
      const bytes = typeof content === 'string' ? Buffer.from(content) : content;
      const executable = path === 'verify.sh';
      await writeFile(join(pkg, path), bytes, { mode: executable ? 0o700 : 0o600 });
      return {
        path,
        executable,
        byteLength: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    })
  );
  const staged: PublicationPackage = { root: pkg, title: 'A synthetic package', files };
  const checked = await validatePublicationPackage(
    relative(process.cwd(), root),
    staged,
    {
      privateTexts:
        scenario === 'protected-identity'
          ? ['Ada Researcher <author@example.test>']
          : scenario?.startsWith('protected-')
            ? ['synthetic-protected-slug', 'synthetic-protected-author']
            : [],
      privateFileSha256: [],
    },
    { run: async () => ({ exitCode: 0 }) }
  );
  await writeFile(join(checked.root, 'do-not-push.txt'), 'outside the checked inventory');
  const cwd = join(root, 'remote');
  const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  await execFile('git', ['init', '--bare', '--quiet', '--template=', '--initial-branch=main', cwd], { env: gitEnv });
  const env = {
    PATH: bin + delimiter + process.env.PATH,
    FIXTURE_LOG: log,
    FIXTURE_ROOT: root,
    FIXTURE_CASE: scenario,
    GIT_DIR: cwd,
    // The local CLI login is independent of any inherited CI token or Git config.
    GH_TOKEN: 'wrong-token',
    GITHUB_TOKEN: 'wrong-token',
  };
  const commands = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row) as string[]);
  const inspect = async (...args: string[]) => (await execFile('git', args, { cwd, env: gitEnv })).stdout;
  const push = async (source: { cwd: string; commit: string }) => {
    await execFile('git', ['push', pathToFileURL(cwd).href, source.commit + ':refs/heads/main'], {
      cwd: source.cwd,
      env: gitEnv,
    });
  };
  return { root, bin, env, checked, staged, inspect, commands, push };
}

for (const scenario of ['disable-actions-fails', 'actions-identity-unavailable']) {
  test('publication pushes when GitHub cannot disable Actions: ' + scenario, async (t) => {
    const { env, root, commands, checked, inspect, push } = await fixture(t, scenario);
    const warnings: string[] = [];
    const github = await connectPublicationGitHub({
      env,
      push: async (source) => {
        const calls = await commands();
        const create = calls.findIndex((args) => args[1] === 'user/repos');
        assert.ok(create >= 0);
        assert.equal(calls[create + 1]?.[1], 'repositories/423');
        assert.equal(
          calls[create + 2]?.[1],
          scenario === 'disable-actions-fails' ? 'repositories/423/actions/permissions' : 'repositories/423'
        );
        assert.equal(warnings.length, 1);
        await push(source);
      },
    });
    await github.checkPrerequisites(root, [], new AbortController().signal);
    const receipt = await github.publish(root, checked, 'manual-replay', async () => 'manual-replay', {
      signal: t.signal,
      validate() {},
      async warn(message) {
        warnings.push(message);
      },
    });
    assert.ok(receipt);
    assert.match(receipt.actionsWarning ?? '', /GitHub did not confirm that Actions were disabled/);
    assert.equal((await inspect('rev-parse', 'main')).trim(), receipt.commit);
  });
}

for (const scenario of ['public-only', 'unadvertised']) {
  test('publication requires private-repository access before drafting: ' + scenario, async (t) => {
    const { env, root, commands } = await fixture(t, scenario);
    const github = await connectPublicationGitHub({ env });
    await assert.rejects(github.checkPrerequisites(root, []), /reporting the repo scope/);
    assert.ok(!(await commands()).some((args) => args.includes('user/repos')));
  });
}

test('publication reports missing gh and a logged-out local account', async (t) => {
  const { bin, env, commands } = await fixture(t, 'logged-out');
  await assert.rejects(
    connectPublicationGitHub({ env: { PATH: join(bin, 'missing') } }),
    /Install the GitHub CLI.*gh auth login/
  );
  await assert.rejects(connectPublicationGitHub({ env }), (error: Error) => {
    assert.match(error.message, /login is unavailable.*gh auth login/);
    assert.doesNotMatch(error.message, /synthetic auth diagnostic/);
    return true;
  });
  assert.deepEqual(await commands(), [['auth', 'status', '--hostname', 'github.com', '--active']]);
});

test('recovery confirms an original push after main advances on the exact repository', async (t) => {
  const receipt = {
    repo: 'https://github.com/sample-author/recovered',
    githubRepositoryId: 423,
    commit: 'a'.repeat(40),
  };
  const connected = await connectPublicationGitHub({ env: (await fixture(t)).env });
  assert.equal(await connected.confirmPushed?.(receipt), true);
  assert.equal(await connected.confirmPushed?.({ ...receipt, githubRepositoryId: 424 }), false);
  const diverged = await connectPublicationGitHub({ env: (await fixture(t, 'replaced-head')).env });
  assert.equal(await diverged.confirmPushed?.(receipt), false);
});

test('a taken slug prompts again and pushes exactly one private commit of the checked bytes', async (t) => {
  const { root, env, checked, inspect, commands, push } = await fixture(t);
  const github = await connectPublicationGitHub({ env, push });
  assert.deepEqual(github.account, {
    id: 123,
    login: 'sample-author',
    name: 'Ada Researcher',
    email: 'author@example.test',
  });
  const prompts: unknown[] = [];
  const signal = new AbortController().signal;
  const result = await github.publish(
    root,
    checked,
    'suggested-slug',
    async (prompt) => {
      prompts.push(prompt);
      return prompt.taken ? 'checked-claim' : 'taken';
    },
    { signal, validate: async (repo) => JSON.stringify({ repo }) }
  );
  assert.deepEqual(prompts, [
    { initialValue: 'suggested-slug', taken: false, signal },
    { initialValue: 'taken', taken: true, signal },
  ]);
  assert.ok(result);
  assert.deepEqual(JSON.parse(await readFile(join(result.recoveryPath, 'publication-history.json'), 'utf8')), {
    repo: result.repo,
  });
  assert.deepEqual(JSON.parse(await readFile(join(result.recoveryPath, 'publication-receipt.json'), 'utf8')), {
    repo: 'https://github.com/sample-author/checked-claim',
    visibilityAtCreation: 'private',
    createdAt: '2026-11-19T11:22:33Z',
    githubRepositoryId: 423,
    commit: (await inspect('rev-parse', 'main')).trim(),
  });
  assert.match(result?.commit ?? '', /^[a-f0-9]{40}$/);
  assert.equal(await inspect('rev-list', '--count', 'main'), '1\n');
  assert.equal(await inspect('show', '-s', '--format=%an <%ae>', 'main'), 'Ada Researcher <author@example.test>\n');
  assert.equal(await inspect('show', 'main:original/raw.txt'), 'source\r\nbytes\r\n');
  assert.deepEqual(
    (await inspect('ls-tree', '-r', '--name-only', 'main')).trim().split('\n'),
    checked.files.map(({ path }) => path).sort()
  );
  assert.match(await inspect('ls-tree', 'main', 'verify.sh'), /^100755 /);
  const creates = (await commands()).filter((args) => args.includes('user/repos'));
  assert.equal(creates.length, 2);
  assert.deepEqual(
    (await commands()).filter((args) => args[1]?.endsWith('/actions/permissions')).map((args) => args[1]),
    ['repositories/423/actions/permissions']
  );
  assert.equal(result.actionsWarning, undefined);
  assert.ok(creates.every((args) => args.includes('private=true') && args.includes('auto_init=false')));
  assert.equal(await result.acknowledgeRecorded(), null);
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith('publication-git-')),
    []
  );
});

test('cancellation and changed package bytes never reach repository creation', async (t) => {
  const { root, env, checked, commands } = await fixture(t, 'no-profile');
  const github = await connectPublicationGitHub({ env, push: async () => assert.fail('unexpected push') });
  assert.deepEqual(github.account, {
    id: 123,
    login: 'sample-author',
    name: 'sample-author',
    email: '123+sample-author@users.noreply.github.com',
  });
  assert.equal(
    await github.publish(root, checked, 'invalid/slug', async ({ initialValue }) => {
      assert.equal(initialValue, '');
      return null;
    }),
    null
  );
  await writeFile(join(checked.root, 'original/raw.txt'), 'other!\r\nbytes\r\n');
  await assert.rejects(
    github.publish(root, checked, 'a-name', async () => assert.fail('unexpected prompt')),
    /checked package/
  );
  assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 0);
});

test('the fresh topic check stops before pushing when the private creation identity changed', async (t) => {
  for (const scenario of [
    'transferred-before-push',
    'visible-before-push',
    'unreadable-id',
    'malformed-id',
    'lost-before-push',
  ]) {
    const { root, env, checked, inspect, commands } = await fixture(t, scenario);
    const github = await connectPublicationGitHub({ env, push: async () => assert.fail('Unexpected push') });
    await assert.rejects(
      github.publish(root, checked, 'initial', async () => 'initial', {
        signal: t.signal,
        validate: () => '{}',
        ...(scenario !== 'malformed-id' && { about: { description: 'A checked proof.', topics: ['lean4'] } }),
      }),
      /no longer matches the private creation receipt|Could not confirm the private GitHub destination/
    );
    assert.equal((await inspect('for-each-ref', 'refs/heads')).trim(), '');
    if (scenario !== 'lost-before-push')
      assert.ok(!(await commands()).some((args) => args[1]?.endsWith('/actions/permissions')));
    const journals = (await readdir(root)).filter((name) => name.startsWith('publication-git-'));
    assert.equal(journals.length, 1);
    assert.equal(
      JSON.parse(await readFile(join(root, journals[0]!, 'publication-created.json'), 'utf8')).githubRepositoryId,
      423
    );
    await assert.rejects(stat(join(root, journals[0]!, 'publication-receipt.json')), { code: 'ENOENT' });
  }
});

test('unrelated GitHub validation and an unexpected public or foreign repo stop before pushing', async (t) => {
  for (const [scenario, slug] of [
    ['public', 'test-private'],
    ['foreign', 'test-owner'],
    ['other', 'invalid'],
  ] as const) {
    const { root, env, checked, commands } = await fixture(t, scenario);
    const github = await connectPublicationGitHub({ env, push: async () => assert.fail('unexpected push') });
    await assert.rejects(
      github.publish(root, checked, slug, async ({ taken }) => {
        assert.equal(taken, false);
        return slug;
      }),
      slug === 'invalid' ? /GitHub rejected.*HTTP 422/ : /Could not confirm.*Check https:\/\/github.com\//
    );
    assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 1);
  }
});

test('push errors leave a private recovery ref and avoid another create or leaking diagnostics', async (t) => {
  const { root, env, checked, commands } = await fixture(t);
  let recovery = '';
  let creationReceipt: string | undefined;
  const github = await connectPublicationGitHub({
    env,
    push: async ({ cwd }) => {
      recovery = cwd;
      creationReceipt = await readFile(join(cwd, 'publication-created.json'), 'utf8');
      throw new Error('synthetic secret diagnostic');
    },
  });
  await assert.rejects(
    github.publish(root, checked, 'one-repo', async () => 'one-repo'),
    (error: Error) => {
      assert.match(error.message, /push could not be confirmed.*sample-author\/one-repo.*Git commit [a-f0-9]{40}/);
      assert.ok(error.message.includes(recovery));
      assert.doesNotMatch(error.message, /synthetic secret diagnostic/);
      return true;
    }
  );
  assert.ok(creationReceipt);
  assert.deepEqual(JSON.parse(creationReceipt), {
    repo: 'https://github.com/sample-author/one-repo',
    commit: (await execFile('git', ['rev-parse', 'main'], { cwd: recovery })).stdout.trim(),
    createdAt: '2026-11-19T11:22:33Z',
    githubRepositoryId: 423,
    visibilityAtCreation: 'private',
  });
  assert.equal((await stat(join(recovery, 'publication-created.json'))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(recovery, 'publication-created.json'), 'utf8'), creationReceipt);
  assert.ok(!(await readdir(recovery)).includes('publication-receipt.json'));
  assert.equal((await stat(recovery)).mode & 0o777, 0o700);
  const local = await execFile('git', ['rev-list', '--count', 'main'], { cwd: recovery });
  assert.equal(local.stdout, '1\n');
  assert.doesNotMatch(await readFile(join(recovery, 'config'), 'utf8'), /token|extraHeader|https:/);
  assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 1);
});

test('older gh falls back to the legacy status command while using its local login', async (t) => {
  const { env, commands } = await fixture(t, 'old-gh');
  const github = await connectPublicationGitHub({ env });
  assert.equal(github.account.login, 'sample-author');
  assert.deepEqual((await commands()).slice(0, 2), [
    ['auth', 'status', '--hostname', 'github.com', '--active'],
    ['auth', 'status', '--hostname', 'github.com'],
  ]);
});

test('the GitHub boundary rejects staged inputs and freezes the validated inventory', async (t) => {
  const { root, env, staged, checked, commands } = await fixture(t);
  const github = await connectPublicationGitHub({ env });
  assert.ok(Object.isFrozen(checked) && Object.isFrozen(checked.files) && checked.files.every(Object.isFrozen));
  for (const input of [staged, { ...checked }]) {
    await assert.rejects(
      github.publish(root, input as CheckedPublicationPackage, 'scanning-required', async () =>
        assert.fail('unexpected prompt')
      ),
      /scanned and replayed package/
    );
  }
  assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 0);
});

test('oversized files are reported before naming the repository or creating it', async (t) => {
  const { root, env, checked, commands } = await fixture(t, 'oversize');
  const github = await connectPublicationGitHub({ env });
  await assert.rejects(
    github.publish(root, checked, 'oversize', async () => assert.fail('unexpected prompt')),
    /larger than 100 MiB: large\.txt/
  );
  assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 0);
});

test('the default push command keeps proxy and CA settings while isolating auth and Git config', async (t) => {
  const { root, bin, env, checked, inspect } = await fixture(t);
  const realGit = (await execFile('which', ['git'])).stdout.trim();
  const probe = join(root, 'push.json');
  const remote = pathToFileURL(join(root, 'remote')).href;
  await writeFile(
    join(bin, 'git'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('push')) {
  require('node:fs').writeFileSync(${JSON.stringify(probe)}, JSON.stringify({
    args, proxy: process.env.HTTPS_PROXY, noProxy: process.env.NO_PROXY, ca: process.env.GIT_SSL_CAINFO,
    trace: process.env.GIT_TRACE_CURL ?? null, config: process.env.GIT_CONFIG_GLOBAL,
    authHeader: process.env.GIT_CONFIG_VALUE_0 === 'Authorization: Basic ' + Buffer.from('x-access-token:synthetic-token').toString('base64'),
  }));
  args[args.length - 2] = ${JSON.stringify(remote)};
}
const result = require('node:child_process').spawnSync(${JSON.stringify(realGit)}, args, {stdio:'inherit'});
process.exit(result.status ?? 1);
`,
    { mode: 0o700 }
  );
  const github = await connectPublicationGitHub({
    env: {
      ...env,
      HTTPS_PROXY: 'http://proxy.example.test:8080',
      NO_PROXY: 'other.example.test',
      SSL_CERT_FILE: '/synthetic-ca.pem',
      GIT_TRACE_CURL: '1',
    },
  });
  const pushed = await github.publish(root, checked, 'default-push', async () => 'default-push');
  assert.ok(pushed);
  assert.deepEqual(JSON.parse(await readFile(probe, 'utf8')), {
    args: [
      '-c',
      'http.followRedirects=false',
      '-c',
      'http.lowSpeedLimit=1',
      '-c',
      'http.lowSpeedTime=120',
      'push',
      '--force-with-lease=refs/heads/main:',
      '--',
      pushed.repo + '.git',
      pushed.commit + ':refs/heads/main',
    ],
    proxy: 'http://proxy.example.test:8080',
    noProxy: 'other.example.test',
    ca: '/synthetic-ca.pem',
    trace: null,
    config: '/dev/null',
    authHeader: true,
  });
  assert.equal(await inspect('rev-parse', 'main'), pushed.commit + '\n');
});

test('redirected input never opens the Clack naming prompt', () => {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import {promptPublicationSlug} from './src/ui/publication.ts'; console.log(await promptPublicationSlug({initialValue:'suggested', taken:false}));",
    ],
    { cwd: new URL('../', import.meta.url), input: '\r', encoding: 'utf8', timeout: 2000 }
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'null\n');
});

test('slug validation admits editable template names and rejects URLs or special path segments', () => {
  assert.equal(publicationSlugError('  eulerian-three-term-real-rootedness  '), undefined);
  for (const value of ['', '..', '.', 'owner/repo', 'path\\repo', 'repo.git', 'a?b', 'n'.repeat(101)])
    assert.ok(publicationSlugError(value), value);
});

test('the final slug shares the checked package privacy exclusions', async (t) => {
  const { root, env, checked, commands } = await fixture(t, 'protected-slug');
  const github = await connectPublicationGitHub({ env, push: async () => assert.fail('unexpected push') });
  await assert.rejects(
    github.publish(root, checked, 'harmless-title', async () => 'synthetic-protected-slug'),
    (error: Error) => {
      assert.match(error.message, /private material/i);
      assert.doesNotMatch(error.message, /synthetic-protected-slug/);
      return true;
    }
  );
  assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 0);
});

test('an ambiguous create preserves the exact local commit and never retries creation', async (t) => {
  const { root, env, checked, commands } = await fixture(t, 'response-lost');
  const github = await connectPublicationGitHub({ env, push: async () => assert.fail('unexpected push') });
  let diagnostic = '';
  const history = JSON.stringify({ attemptId: 'fixture-attempt', spendUsd: 1.23 }) + '\n';
  await assert.rejects(
    github.publish(root, checked, 'uncertain', async () => 'uncertain', {
      signal: new AbortController().signal,
      async validate() {
        return history;
      },
    }),
    (error: Error) => {
      diagnostic = error.message;
      assert.match(diagnostic, /Could not confirm.*sample-author\/uncertain.*available for recovery/);
      return true;
    }
  );
  const dirs = (await readdir(root)).filter((name) => name.startsWith('publication-git-'));
  assert.equal(dirs.length, 1);
  const recovery = join(root, dirs[0]!);
  const commit = (await execFile('git', ['rev-parse', 'main'], { cwd: recovery })).stdout.trim();
  assert.ok(diagnostic.includes(commit) && diagnostic.includes(recovery));
  const intentPath = join(recovery, 'publication-intent.json');
  assert.equal((await stat(intentPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(intentPath, 'utf8')), {
    repo: 'https://github.com/sample-author/uncertain',
    commit,
    visibilityAtCreation: 'private',
  });
  const historyPath = join(recovery, 'publication-history.json');
  assert.equal((await stat(historyPath)).mode & 0o777, 0o600);
  assert.equal(await readFile(historyPath, 'utf8'), history);
  assert.ok((await commands()).some(([kind, payload]) => kind === 'seen-history' && payload === history));
  assert.ok(
    (await commands()).some(
      ([kind, repo, sha]) =>
        kind === 'seen-intent' && repo === 'https://github.com/sample-author/uncertain' && sha === commit
    )
  );
  assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 1);
});

test('managed GitHub usernames are accepted and unusable Git display names fall back to the login', async (t) => {
  const { env } = await fixture(t, 'managed');
  const github = await connectPublicationGitHub({ env });
  assert.equal(github.account.login, 'sample_author');
  assert.equal(github.account.name, 'sample_author');
});

test('cleanup failure preserves the confirmed receipt and reports the local path', async (t) => {
  const { root, env, checked, inspect, push } = await fixture(t);
  let localGit = '';
  const remove = fsPromises.rm;
  const fake = t.mock.method(
    fsPromises,
    'rm',
    async (file: Parameters<typeof remove>[0], options?: Parameters<typeof remove>[1]) => {
      if (file === localGit + '.completed') {
        await fsPromises.unlink(join(file, 'publication-topics.json'));
        throw new Error('synthetic cleanup failure');
      }
      return remove(file, options);
    }
  );
  syncBuiltinESMExports();
  try {
    const github = await connectPublicationGitHub({
      env,
      push: async (source) => {
        localGit = source.cwd;
        await push(source);
      },
    });
    const receipt = await github.publish(root, checked, 'clean-up-later', async () => 'clean-up-later');
    assert.ok(receipt);
    assert.equal(receipt.commit, (await inspect('rev-parse', 'main')).trim());
    await writeFile(join(localGit, 'publication-topics.json'), '{}', { mode: 0o600 });
    const retired = localGit + '.completed';
    assert.equal(await receipt.acknowledgeRecorded(), 'Could not remove temporary Git files at ' + retired + '.');
    await assert.rejects(stat(localGit), { code: 'ENOENT' });
    assert.equal((await stat(join(retired, 'publication-receipt.json'))).mode & 0o777, 0o600);
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
  }
  const unexpected = async () => assert.fail('a retired journal must only finish deleting temporary files');
  await recoverConfirmedPublications(
    root,
    { recordPublication: unexpected },
    new AbortController().signal,
    { line: unexpected },
    unexpected,
    unexpected
  );
  await assert.rejects(stat(localGit + '.completed'), { code: 'ENOENT' });
});

const promptCommand = `stty cols 80 rows 24 && "${process.execPath}" --input-type=module -e "import {promptPublicationSlug} from './src/ui/publication.ts'; console.log('SLUG RESULT', await promptPublicationSlug({initialValue:'taken', taken:true}));"`;

test('Clack uses the terminal policy even when CI or dumb terminals have a PTY', {
  skip: noUtilLinuxPty && 'requires util-linux script',
}, () => {
  for (const env of [{ TERM: 'dumb' }, { TERM: 'xterm', CI: '1' }]) {
    const result = spawnSync('script', ['-qec', promptCommand, '/dev/null'], {
      cwd: new URL('../', import.meta.url),
      env: { ...process.env, ...env },
      input: '',
      encoding: 'utf8',
      timeout: 4000,
    });
    assert.equal(result.status, 0, result.stderr);
    // The answer, not the console's styling: `console.log` styles a bare `null` wherever Node finds a color terminal,
    // as on a GitHub Actions runner's PTY.
    assert.equal(stripVTControlCharacters(result.stdout).trim(), 'SLUG RESULT null');
  }
});

test('a participant can replace a taken slug in a terminal', {
  skip: noUtilLinuxPty && 'requires util-linux script',
}, async (t) => {
  const child = spawn('script', ['-qefc', promptCommand, '/dev/null'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, CI: '', TERM: 'xterm' },
    timeout: 4000,
  });
  t.after(() => {
    child.kill();
  });
  let output = '';
  let typed = false;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
    if (!typed && output.includes('Choose another name') && output.includes('taken')) {
      typed = true;
      child.stdin.write('\x7f'.repeat('taken'.length) + 'replacement\r');
    }
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 0, output);
  assert.match(output, /SLUG RESULT replacement/);
});

test('Git author and committer metadata respect the validated exclusion list', async (t) => {
  for (const scenario of ['protected-author', 'protected-email', 'protected-identity']) {
    const { root, env, checked, commands } = await fixture(t, scenario);
    const github = await connectPublicationGitHub({ env });
    await assert.rejects(
      github.publish(root, checked, 'public-claim', async () => assert.fail('unexpected prompt')),
      (error: Error) => {
        assert.match(error.message, /private material/i);
        assert.doesNotMatch(error.message, /synthetic-protected-author|Ada Researcher/);
        return true;
      }
    );
    assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 0);
  }
});

test('the compressed Git pack limit is checked before naming or creating the repo', async (t) => {
  const { root, bin, env, checked, commands } = await fixture(t);
  const realGit = (await execFile('which', ['git'])).stdout.trim();
  await writeFile(
    join(bin, 'git'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'pack-objects') {
  require('node:fs').readFileSync(0);
  const result = require('node:child_process').spawnSync('head', ['-c', '2147483649', '/dev/zero'], {stdio:'inherit'});
  process.exit(result.status ?? 1);
}
const result = require('node:child_process').spawnSync(${JSON.stringify(realGit)}, args, {stdio:'inherit'});
process.exit(result.status ?? 1);
`,
    { mode: 0o700 }
  );
  const github = await connectPublicationGitHub({ env });
  await assert.rejects(
    github.publish(root, checked, 'one-push', async () => assert.fail('unexpected prompt')),
    /compressed publication exceeds GitHub’s 2 GiB limit/
  );
  assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 0);
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith('publication-git-')),
    []
  );
});

test('cleanup failures cannot replace cancellation or a rejection', async (t) => {
  const { root, env, checked } = await fixture(t);
  const remove = fsPromises.rm;
  const fake = t.mock.method(
    fsPromises,
    'rm',
    async (file: Parameters<typeof remove>[0], options?: Parameters<typeof remove>[1]) => {
      if (typeof file === 'string' && /\/publication-git-[^/]+$/.test(file))
        throw new Error('synthetic cleanup failure');
      return remove(file, options);
    }
  );
  syncBuiltinESMExports();
  try {
    const github = await connectPublicationGitHub({ env });
    assert.equal(await github.publish(root, checked, 'cancelled', async () => null), null);
    await assert.rejects(
      github.publish(root, checked, 'invalid', async () => 'invalid'),
      /GitHub rejected.*HTTP 422/
    );
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
  }
});

test('gh without the local token command asks for an upgrade', async (t) => {
  const { env } = await fixture(t, 'old-no-token');
  await assert.rejects(connectPublicationGitHub({ env }), /Update the GitHub CLI.*gh auth token/);
});

test('a confirmed push remains recoverable if persisting its receipt fails', async (t) => {
  const { root, env, checked, inspect, push } = await fixture(t);
  const github = await connectPublicationGitHub({
    env,
    push: async (source) => {
      await push(source);
      await writeFile(join(source.cwd, 'publication-receipt.json'), 'conflicting synthetic bytes', { mode: 0o600 });
    },
  });
  const receipt = await github.publish(root, checked, 'receipt-recovery', async () => 'receipt-recovery');
  assert.ok(receipt);
  assert.ok(receipt.recoveryWarning?.includes(receipt.recoveryPath));
  assert.equal(receipt.commit, (await inspect('rev-parse', 'main')).trim());
  const intent = JSON.parse(await readFile(join(receipt.recoveryPath, 'publication-intent.json'), 'utf8'));
  assert.equal(intent.commit, receipt.commit);
  assert.equal(intent.repo, receipt.repo);
});

test('Git versions that cannot isolate config fail before creating a repository', async (t) => {
  const { root, bin, env, checked, commands } = await fixture(t);
  await writeFile(join(bin, 'git'), '#!/bin/sh\nprintf "git version 2.30.2\\n"\n', { mode: 0o700 });
  const github = await connectPublicationGitHub({ env });
  await assert.rejects(github.checkPrerequisites(join(root, 'missing'), checked.files), /ENOENT/);
  await assert.rejects(
    github.checkPrerequisites(root, checked.files, new AbortController().signal),
    /Git 2\.32 or later/
  );
  await assert.rejects(
    github.publish(root, checked, 'old-git', async () => assert.fail('unexpected prompt')),
    /Git 2\.32 or later/
  );
  assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 0);
});

test('object sync failure prevents a remote creation request', async (t) => {
  const { root, env, checked, commands } = await fixture(t);
  const originalOpen = fsPromises.open;
  const fake = t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof originalOpen>) => {
    const handle = await originalOpen(...args);
    const file = args[0];
    if (typeof file === 'string' && file.includes('/publication-git-') && file.includes('/objects/')) {
      t.mock.method(handle, 'sync', async () => {
        throw new Error('synthetic object sync failure');
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const github = await connectPublicationGitHub({ env });
    await assert.rejects(
      github.publish(root, checked, 'durability-check', async () => assert.fail('unexpected prompt')),
      /synthetic object sync failure/
    );
    assert.equal((await commands()).filter((args) => args.includes('user/repos')).length, 0);
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
  }
});

test('destination validation and cancellation fence real gh creation arguments', async (t) => {
  const { root, env, checked, commands } = await fixture(t);
  const github = await connectPublicationGitHub({ env, push: async () => assert.fail('unexpected push') });
  const controller = new AbortController();
  await assert.rejects(
    github.publish(root, checked, 'chosen', async () => 'edited', {
      signal: controller.signal,
      async validate(repo) {
        assert.equal(repo, 'https://github.com/sample-author/edited');
        await new Promise<void>((resolve) => setImmediate(resolve));
        throw new Error('draft refused');
      },
    }),
    /draft refused/
  );
  await assert.rejects(
    github.publish(root, checked, 'chosen', async () => 'edited', {
      signal: controller.signal,
      validate() {
        controller.abort();
      },
    }),
    /abort/i
  );
  await assert.rejects(
    github.publish(root, checked, 'chosen', async () => 'edited', {
      signal: new AbortController().signal,
      validate: async () => '{}',
      async checkCurrent() {
        const recovery = (await readdir(root)).find((name) => name.startsWith('publication-git-'));
        assert.ok(recovery);
        const files = await readdir(join(root, recovery));
        assert.ok(files.includes('publication-intent.json') && files.includes('publication-history.json'));
        throw new Error('selected checks were superseded during recovery sync');
      },
    }),
    /selected checks were superseded/
  );
  assert.ok(!(await commands()).some((args) => args.includes('user/repos')));
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith('publication-git-')),
    []
  );
});

test('an abort signal closes an active Clack slug prompt without an answer', {
  skip: noUtilLinuxPty && 'requires util-linux script',
}, async () => {
  const command = promptCommand
    .replace('taken:true}', 'taken:true,signal:AbortSignal.timeout(500)}')
    .replace("console.log('SLUG RESULT', await", "try { console.log('SLUG RESULT', await")
    .replace('}));', '})); } catch (error) { console.log(error.name, error.message); process.exitCode = 130; }');
  const child = spawn('script', ['-qefc', command, '/dev/null'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, CI: '', TERM: 'xterm' },
    timeout: 4000,
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 130, output);
  assert.match(output, /Choose another name/);
  assert.match(output, /AbortError Prompt cancelled/);
});

test('cleans up an active pre-creation Git pack when interrupted', async (t) => {
  const { root, bin, env, checked, commands } = await fixture(t);
  const realGit = (await execFile('which', ['git'])).stdout.trim();
  const packing = join(root, 'packing');
  const completed = join(root, 'pack-completed');
  await writeFile(
    join(bin, 'git'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'pack-objects') {
  const fs = require('node:fs');
  fs.readFileSync(0);
  fs.writeFileSync(${JSON.stringify(packing)}, '');
  setTimeout(() => fs.writeFileSync(${JSON.stringify(completed)}, ''), 800);
} else {
  const result = require('node:child_process').spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
`,
    { mode: 0o700 }
  );
  const github = await connectPublicationGitHub({ env });
  const controller = new AbortController();
  const interrupted = assert.rejects(
    github.publish(root, checked, 'chosen', async () => assert.fail('unexpected prompt'), {
      signal: controller.signal,
      validate: () => assert.fail('unexpected destination'),
    }),
    /abort/i
  );
  const started = Date.now();
  while (!(await readdir(root)).includes('packing') && Date.now() - started < 4000) {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  controller.abort();
  await interrupted;
  const files = await readdir(root);
  assert.ok(files.includes('packing'));
  assert.ok(!files.includes('pack-completed'));
  assert.ok(!files.some((path) => path.startsWith('publication-git-')));
  assert.ok(!(await commands()).some((args) => args.includes('user/repos')));
});

test('interactive Ctrl-C from the slug prompt has the same cancellation type as the attempt picker', {
  skip: noUtilLinuxPty && 'requires util-linux script',
}, async () => {
  const command = promptCommand
    .replace("console.log('SLUG RESULT', await", "try { console.log('SLUG RESULT', await")
    .replace(
      'taken:true}));',
      'taken:true})); } catch (error) { console.log(error.name, error.message); process.exitCode = 130; }'
    );
  const child = spawn('script', ['-qefc', command, '/dev/null'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, CI: '', TERM: 'xterm' },
    timeout: 4000,
  });
  let output = '';
  let interrupted = false;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
    if (!interrupted && output.includes('Choose another name')) {
      interrupted = true;
      child.stdin.write('\x03');
    }
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 130, output);
  assert.match(output, /AbortError Prompt cancelled/);
});

test('interrupting GitHub authentication cancels the active read and skips token/profile calls', async (t) => {
  const { root, env, commands } = await fixture(t, 'auth-delay');
  const controller = new AbortController();
  const action = assert.rejects(connectPublicationGitHub({ env, signal: controller.signal }), /abort/i);
  const started = Date.now();
  while (!(await readdir(root)).includes('gh.log') && Date.now() - started < 4000) {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  controller.abort();
  await action;
  assert.deepEqual(
    (await commands()).map((args) => args.slice(0, 2)),
    [['auth', 'status']]
  );
});

test('terminal Ctrl-C keeps confirmed GitHub creation and push recoverable', {
  skip: noUtilLinuxPty && 'requires util-linux script',
}, async (t) => {
  for (const phase of ['create', 'push', 'push-timeout']) {
    await t.test(phase, async (t) => {
      const { root, bin, env, staged } = await fixture(t, 'tty-' + phase);
      const marker = join(root, 'writing');
      const expired = phase === 'push-timeout';
      const leakMarker = join(root, 'helper-survived');
      const realGit = (await execFile('which', ['git'])).stdout.trim();
      await writeFile(
        join(bin, 'git'),
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('push')) {
  if (${expired}) {
    const helper = require('node:child_process').spawn(process.execPath, ['-e',
      ${JSON.stringify("setTimeout(() => require('node:fs').writeFileSync(" + JSON.stringify(leakMarker) + ", ''), 600)")}],
      { stdio: 'inherit' });
    helper.once('spawn', () => require('node:fs').writeFileSync(${JSON.stringify(marker)}, ''));
  } else if (${JSON.stringify(phase)} === 'push') {
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
    setTimeout(() => process.exit(0), 600);
  } else process.exit(0);
} else {
  const result = require('node:child_process').spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
`,
        { mode: 0o700 }
      );
      const script = join(root, 'interrupt-publish.mts');
      await writeFile(
        script,
        `
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { withInterrupt } from ${JSON.stringify(new URL('../src/interrupt.ts', import.meta.url).href)};
import { connectPublicationGitHub } from ${JSON.stringify(new URL('../src/launch/publish/github.ts', import.meta.url).href)};
import { validatePublicationPackage } from ${JSON.stringify(new URL('../src/launch/publish/validation.ts', import.meta.url).href)};
await withInterrupt(async (signal) => {
  const root = ${JSON.stringify(root)};
  const checked = await validatePublicationPackage(root, ${JSON.stringify(staged)},
    { privateTexts: [], privateFileSha256: [] }, { run: async () => ({ exitCode: 0 }) });
  const github = await connectPublicationGitHub({ signal });
  const publish = () => github.publish(root, checked, 'settled', async () => 'settled', { signal, validate: () => '{}' });
  if (${expired}) {
    const setTimer = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...args) =>
      setTimer(callback, delay === 30000 && signal.aborted ? 50 : delay, ...args);
    try {
      await assert.rejects(publish(), /push could not be confirmed/);
    } finally {
      globalThis.setTimeout = setTimer;
    }
    const recovery = (await readdir(root)).find((name) => name.startsWith('publication-git-'));
    assert.ok(recovery);
    const files = await readdir(root + '/' + recovery);
    assert.ok(files.includes('publication-intent.json'));
    assert.ok(!files.includes('publication-receipt.json'));
    assert.ok(!(await readdir(root)).includes('helper-survived'));
    console.log('PUSH UNCONFIRMED');
    return;
  }
  const result = await publish();
  assert.ok(signal.aborted, 'the terminal interrupt reached the parent');
  assert.ok(result);
  const saved = JSON.parse(await readFile(result.recoveryPath + '/publication-receipt.json', 'utf8'));
  assert.equal(saved.commit, result.commit);
  assert.equal(saved.repo, 'https://github.com/sample-author/settled');
  console.log('CONFIRMED', saved.repo);
});
`
      );
      const child = spawn('script', ['-qefc', 'exec "$FIXTURE_NODE" "$FIXTURE_SCRIPT"', '/dev/null'], {
        env: {
          ...process.env,
          ...env,
          FIXTURE_MARKER: marker,
          FIXTURE_NODE: process.execPath,
          FIXTURE_SCRIPT: script,
        },
        timeout: 8000,
      });
      let interruptSent = false;
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk;
      });
      const watch = setInterval(() => {
        void stat(marker).then(
          () => {
            if (!interruptSent) {
              interruptSent = true;
              child.stdin.write('\x03');
            }
          },
          () => {}
        );
      }, 25);
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        assert.equal(interruptSent, true, output);
        assert.equal(code, 0, output);
        assert.match(output, expired ? /PUSH UNCONFIRMED/ : /CONFIRMED https:\/\/github\.com\/sample-author\/settled/);
      } finally {
        clearInterval(watch);
      }
    });
  }
});

test('connection cancellation fences creation with or without a separate create signal', async (t) => {
  const { root, env, checked, commands } = await fixture(t);
  const controller = new AbortController();
  const github = await connectPublicationGitHub({
    env,
    signal: controller.signal,
    push: async () => assert.fail('unexpected push'),
  });
  await assert.rejects(
    github.publish(root, checked, 'interrupt', async ({ signal }) => {
      assert.equal(signal, controller.signal);
      controller.abort();
      return 'interrupt';
    }),
    { name: 'AbortError' }
  );
  await assert.rejects(
    github.publish(root, checked, 'interrupt', async () => assert.fail('unexpected slug prompt'), {
      signal: new AbortController().signal,
      validate: () => assert.fail('unexpected validation'),
    }),
    { name: 'AbortError' }
  );
  assert.ok(!(await commands()).some((args) => args.includes('user/repos')));
  assert.ok(!(await readdir(root)).some((name) => name.startsWith('publication-git-')));
});

test('hides an excluded model suggestion before prompting and accepts a public replacement', async (t) => {
  const { root, env, checked, commands, push } = await fixture(t, 'protected-slug');
  const github = await connectPublicationGitHub({ env, push });
  const receipt = await github.publish(root, checked, 'synthetic-protected-slug', async ({ initialValue }) => {
    assert.equal(initialValue, '');
    return 'public-claim';
  });
  assert.equal(receipt?.repo, 'https://github.com/sample-author/public-claim');
  const creation = (await commands()).filter((args) => args.includes('user/repos'));
  assert.equal(creation.length, 1);
  assert.ok(creation[0]!.includes('name=public-claim'));
});
