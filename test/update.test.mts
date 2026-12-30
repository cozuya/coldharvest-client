// 0.1.34: `ch update` and the once-a-day "Update now?", against synthetic installs, npm and releases.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { PassThrough } from 'node:stream';
import { run } from '../src/app.ts';
import type { CliContext } from '../src/context.ts';
import { EXIT } from '../src/exit-codes.ts';
import { launchJournalRoot } from '../src/launch/journal.ts';
import { newerRelease } from '../src/launch/release-number.ts';
import {
  installation,
  localDay,
  noteNewerRelease,
  offerUpdate,
  readUpdateNotice,
  registerCommand,
  RELEASES,
  updateColdHarvest,
  updateHost,
  workOpenHere,
  writeUpdateNotice,
  type UpdateHost,
} from '../src/launch/update.ts';
import { verificationToolchainRoot } from '../src/launch/verification-toolchain.ts';
import { acquirePathLock } from '../src/persistence/path-lock.ts';
import { releaseProfile } from '../src/profile.ts';

const signal = new AbortController().signal;
const target = `${process.platform}-${process.arch}`;
async function setup(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'coldharvest-update-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  await fs.mkdir(state, { mode: 0o700 });
  const lines: string[] = [];
  const answers: (boolean | null)[] = [];
  const ui = {
    line: async (text: string) => void lines.push(text),
    request: async <T,>(_label: string, _success: string, work: () => Promise<T>) => work(),
    confirm: async (message: string) => {
      lines.push('? ' + message);
      return answers.shift() ?? null;
    },
  };
  const context = {
    profile: releaseProfile('https://synthetic.example'),
    commandName: 'ch' as const,
    version: '0.1.33',
    env: { PATH: process.env.PATH, HOME: root } as NodeJS.ProcessEnv,
  };
  return { root, state, lines, answers, ui, context };
}
const never: UpdateHost = {
  read: async (argv) => assert.fail('ran ' + argv.join(' ')),
  run: async (argv) => assert.fail('ran ' + argv.join(' ')),
  fetch: async (url) => assert.fail('fetched ' + String(url)),
  target,
};

test('release numbers compare as numbers; a malformed one is never newer', () => {
  for (const [theirs, ours, newer] of [
    ['0.1.34', '0.1.33', true],
    ['0.1.100', '0.1.99', true],
    ['0.2.0', '0.1.99', true],
    ['0.1.33', '0.1.33', false],
    ['0.1.32', '0.1.33', false],
    ['0.1.34', '0.1.34-local.1', true],
    ['0.1.33', '0.1.34-local.1', false],
    ['0.1.34', '0.1.34+build', false],
    ['0.1.34-rc.1', '0.1.33', false],
    ['v0.1.34', '0.1.33', false],
    ['0.1.34\n', '0.1.33', false],
    [null, '0.1.33', false],
    ['0.1.34', 'synthetic', false],
  ] as const)
    assert.equal(newerRelease(theirs, ours), newer, `${theirs} over ${ours}`);
});

test('each kind of install is told apart by where it is', () => {
  const release = { profile: releaseProfile('https://synthetic.example'), commandName: 'ch' as const };
  const npm = '/usr/lib/node_modules/coldharvest/dist/cli.js';
  assert.deepEqual(installation(release, npm), { kind: 'npm', modules: '/usr/lib/node_modules' });
  assert.deepEqual(
    installation({ ...release, standalone: true }, '/opt/coldharvest-0.1.33-linux-x64/lib/dist/cli.js'),
    { kind: 'archive', directory: '/opt/coldharvest-0.1.33-linux-x64' }
  );
  assert.deepEqual(installation({ ...release, commandName: 'npx coldharvest' }, npm), { kind: 'npx' });
  for (const other of [
    '/home/someone/.local/share/pnpm/global/5/.pnpm/coldharvest@0.1.33/node_modules/coldharvest/dist/cli.js',
    '/home/someone/.config/yarn/global/node_modules/coldharvest/dist/cli.js',
    '/home/someone/.bun/install/global/node_modules/coldharvest/dist/cli.js',
    '/home/someone/source/dist/cli.js',
  ])
    assert.deepEqual(installation(release, other), { kind: 'other' }, other);
  assert.deepEqual(installation({ ...release, profile: { ...release.profile, kind: 'development' } as never }, npm), {
    kind: 'checkout',
  });
});

test('update: an npm install runs the exact npm command it names, then checks the new version', async (t) => {
  const f = await setup(t);
  const modules = path.join(f.root, 'lib/node_modules');
  const cliPath = path.join(modules, 'coldharvest/dist/cli.js');
  await fs.mkdir(path.dirname(cliPath), { recursive: true });
  let installed = '0.1.33';
  let newest = '0.1.34';
  let result: { code: number | null; error: string | null } = { code: 0, error: null };
  const ran: string[] = [];
  const host: UpdateHost = {
    ...never,
    read: async (argv) => {
      if (argv.join(' ') === 'npm root --global') return { code: 0, stdout: modules + '\n' };
      if (argv.join(' ') === 'npm view coldharvest@latest version') return { code: 0, stdout: newest + '\n' };
      assert.deepEqual(argv, [process.execPath, cliPath, '--version']);
      return { code: 0, stdout: installed + '\n' };
    },
    run: async (argv) => {
      // It has said what it will do before it does it.
      assert.match(
        f.lines.at(-1)!,
        /from 0\.1\.33 to 0\.1\.34\. This runs: npm install --global coldharvest@0\.1\.34$/
      );
      ran.push(argv.join(' '));
      if (result.code === 0) installed = newest;
      return result;
    },
  };
  const options = { ...f, signal, host, cliPath };
  result = { code: 243, error: 'exit status 243' };
  assert.equal(await updateColdHarvest(options), EXIT.setup);
  assert.match(f.lines.at(-1)!, /did not finish \(exit status 243\)\. ColdHarvest here is 0\.1\.33\./);
  assert.match(
    f.lines.at(-1)!,
    /To try the update yourself, run: npm install --global coldharvest@0\.1\.34\..*never use sudo/
  );
  result = { code: 0, error: null };
  assert.equal(await updateColdHarvest(options), EXIT.ok);
  assert.match(f.lines.at(-1)!, /^ColdHarvest is now 0\.1\.34\./);
  assert.deepEqual(ran, Array(2).fill('npm install --global coldharvest@0.1.34'));

  newest = '0.1.33';
  assert.equal(await updateColdHarvest(options), EXIT.ok);
  assert.equal(f.lines.at(-1), 'ch 0.1.33 is the newest version.');
  newest = 'npm error';
  assert.equal(await updateColdHarvest(options), EXIT.setup);
  assert.match(f.lines.at(-1)!, /Nothing was changed/);
  // Another npm's folder: that npm would install a second copy beside this one.
  const elsewhere: UpdateHost = { ...never, read: async () => ({ code: 0, stdout: path.join(f.root, 'other') }) };
  assert.equal(await updateColdHarvest({ ...options, host: elsewhere }), EXIT.setup);
  assert.match(f.lines.at(-1)!, /would not update this one/);
  assert.equal(ran.length, 2);
});

test('update: an npm version that does not start is replaced by the old one again', async (t) => {
  const f = await setup(t);
  const modules = path.join(f.root, 'lib/node_modules');
  const cliPath = path.join(modules, 'coldharvest/dist/cli.js');
  await fs.mkdir(path.dirname(cliPath), { recursive: true });
  let installed = '0.1.33';
  let restores = true;
  const ran: string[] = [];
  const host: UpdateHost = {
    ...never,
    read: async (argv) => {
      if (argv[1] === 'root') return { code: 0, stdout: modules };
      if (argv[1] === 'view') return { code: 0, stdout: '0.1.34' };
      // It names its version and then ends with an error: that is not a start.
      return installed === '0.1.34' ? { code: 1, stdout: '0.1.34\n' } : { code: 0, stdout: installed };
    },
    run: async (argv) => {
      ran.push(argv.join(' '));
      if (argv.at(-1) === 'coldharvest@0.1.34' || restores) installed = argv.at(-1)!.split('@')[1]!;
      return { code: 0, error: null };
    },
  };
  const options = { ...f, signal, host, cliPath };
  assert.equal(await updateColdHarvest(options), EXIT.setup);
  assert.deepEqual(ran, ['npm install --global coldharvest@0.1.34', 'npm install --global coldharvest@0.1.33']);
  assert.match(f.lines.at(-2)!, /0\.1\.34 does not start here\. Putting 0\.1\.33 back: npm install/);
  assert.match(f.lines.at(-1)!, /the new version did not start\)\. ColdHarvest here is 0\.1\.33\./);
  restores = false;
  assert.equal(await updateColdHarvest(options), EXIT.setup);
  assert.match(f.lines.at(-1)!, /does not start now\. To go back, run: npm install --global coldharvest@0\.1\.33\./);
  // Ctrl+C while npm works: how to get a working copy back is said before the command ends.
  installed = '0.1.33';
  const stop = new AbortController();
  const interrupted: UpdateHost = { ...host, run: async () => (stop.abort(), { code: null, error: 'stopped' }) };
  await assert.rejects(updateColdHarvest({ ...options, host: interrupted, signal: stop.signal }));
  assert.match(
    f.lines.at(-1)!,
    /^Interrupted\. If .* no longer starts, run: npm install --global coldharvest@0\.1\.33$/
  );
});

/** A synthetic release archive whose `bin/coldharvest` prints `says`. */
async function release(root: string, version: string, says = version) {
  const folder = `coldharvest-${version}-${target}`;
  const build = await fs.mkdtemp(path.join(root, 'build-'));
  await program(path.join(build, folder), says);
  const file = path.join(build, `${folder}.tar.gz`);
  assert.equal(spawnSync('tar', ['-czf', file, '-C', build, folder]).status, 0);
  const bytes = await fs.readFile(file);
  return { name: `${folder}.tar.gz`, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
async function program(directory: string, says: string) {
  await fs.mkdir(path.join(directory, 'bin'), { recursive: true });
  await fs.writeFile(path.join(directory, 'bin/coldharvest'), `#!/bin/sh\necho ${says}\n`, { mode: 0o755 });
}

test('update: an archive is checked, unpacked beside the old one and switched to; anything wrong keeps the old', {
  skip: process.platform === 'win32',
}, async (t) => {
  const f = await setup(t);
  const place = path.join(f.root, 'opt');
  const old = path.join(place, `coldharvest-0.1.33-${target}`);
  await program(old, '0.1.33');
  const bin = path.join(f.root, 'bin');
  await fs.mkdir(bin);
  await fs.symlink(path.join(old, 'bin/coldharvest'), path.join(bin, 'coldharvest'));
  await fs.symlink('coldharvest', path.join(bin, 'ch'));
  // Another program named `ch` is not ours to change.
  const others = path.join(f.root, 'others');
  await fs.mkdir(others);
  await fs.symlink('/bin/true', path.join(others, 'ch'));
  // Where the install steps put the link, though it is not on PATH here.
  const own = path.join(f.root, '.local/bin');
  await fs.mkdir(own, { recursive: true });
  await fs.symlink(path.join(old, 'bin/coldharvest'), path.join(own, 'coldharvest'));
  const env = { PATH: [bin, others, '/usr/bin', '/bin'].join(path.delimiter), HOME: f.root };
  const context = { ...f.context, env, standalone: true };
  let newest = '0.1.34';
  let served = await release(f.root, '0.1.34');
  let sums = `${'0'.repeat(64)}  coldharvest-0.1.34-other-arch.tar.gz\n${served.sha256}  ${served.name}\n`;
  const fetched: string[] = [];
  const host: UpdateHost = {
    ...updateHost(env, f.root),
    run: never.run,
    fetch: async (input) => {
      const url = String(input);
      fetched.push(url);
      if (url === `${RELEASES}/latest`)
        return new Response(null, { status: 302, headers: { location: `${RELEASES}/tag/v${newest}` } });
      if (url === `${RELEASES}/download/v${newest}/SHA256SUMS`) return new Response(sums);
      if (url === `${RELEASES}/download/v${newest}/${served.name}`) return new Response(served.bytes);
      return new Response(null, { status: 404 });
    },
  };
  const options = { ...f, context, signal, host, cliPath: path.join(old, 'lib/dist/cli.js') };
  const runs = (name: string) => spawnSync(path.join(bin, name), { encoding: 'utf8' }).stdout.trim();
  const unchanged = async () => {
    assert.deepEqual([runs('coldharvest'), runs('ch')], ['0.1.33', '0.1.33']);
    assert.deepEqual(await fs.readdir(place), [path.basename(old)]);
  };

  const good = { served, sums };
  // A damaged download, a release without this platform's archive, and one that does not start.
  sums = sums.replace(served.sha256, 'f'.repeat(64));
  assert.equal(await updateColdHarvest(options), EXIT.setup);
  assert.match(f.lines.at(-1)!, /does not match the release's checksum, so it was deleted/);
  await unchanged();
  sums = `${served.sha256}  coldharvest-0.1.34-other-arch.tar.gz\n`;
  assert.equal(await updateColdHarvest(options), EXIT.setup);
  assert.match(f.lines.at(-1)!, /has no archive for this computer/);
  await unchanged();
  served = await release(f.root, '0.1.34', 'broken');
  sums = `${served.sha256}  ${served.name}\n`;
  assert.equal(await updateColdHarvest(options), EXIT.setup);
  assert.match(f.lines.at(-1)!, /0\.1\.34 did not start on this computer\. You still have 0\.1\.33\./);
  await unchanged();

  ({ served, sums } = good);
  // A folder of that name which nobody checked, though it starts: it is moved aside, and never the one used.
  const destination = path.join(place, `coldharvest-0.1.34-${target}`);
  await program(destination, '0.1.34');
  await fs.writeFile(path.join(destination, 'unchecked'), '');
  assert.equal(await updateColdHarvest(options), EXIT.ok);
  assert.match(f.lines.at(-3)!, /^Updating ColdHarvest from 0\.1\.33 to 0\.1\.34\. This downloads /);
  const aside = /that was already there is now (.*); you can delete it\.$/.exec(f.lines.at(-2)!)![1]!;
  assert.deepEqual((await fs.readdir(aside)).sort(), ['bin', 'unchecked']);
  assert.deepEqual(await fs.readdir(destination), ['bin']);
  await fs.rm(aside, { recursive: true });
  assert.match(f.lines.at(-1)!, /^ColdHarvest is now 0\.1\.34\..* old version is still in /);
  assert.deepEqual([runs('coldharvest'), runs('ch')], ['0.1.34', '0.1.34']);
  assert.equal(await fs.readlink(path.join(bin, 'ch')), 'coldharvest');
  assert.equal(await fs.readlink(path.join(own, 'coldharvest')), path.join(destination, 'bin/coldharvest'));
  assert.equal(await fs.readlink(path.join(others, 'ch')), '/bin/true');
  assert.deepEqual((await fs.readdir(place)).sort(), [path.basename(old), `coldharvest-0.1.34-${target}`]);
  assert.ok(fetched.every((url) => url.startsWith(RELEASES + '/')));

  newest = '0.1.33';
  assert.equal(await updateColdHarvest(options), EXIT.ok);
  assert.equal(f.lines.at(-1), 'ch 0.1.33 is the newest version.');
});

test('update: refused while another command works here, and a stopped command’s lock does not count', async (t) => {
  const f = await setup(t);
  const cliPath = path.join(f.root, 'lib/node_modules/coldharvest/dist/cli.js');
  const options = { ...f, signal, host: never, cliPath };
  // This process holds one: its own locks are no other command's.
  const release = await acquirePathLock(path.join(f.state, 'attempt-locks'), path.join(f.state, 'attempt-locks/own'));
  assert.equal(await workOpenHere(f.state, f.context.env), false);
  await release();
  const lockModule = new URL('../src/persistence/path-lock.ts', import.meta.url).href;
  for (const folder of [
    'command-locks',
    'attempt-locks',
    'verification/account',
    'novelty-checks/account/attempt/locks',
    null,
  ]) {
    const root = folder ? path.join(f.state, folder) : verificationToolchainRoot(f.context.env);
    const holder = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `const { acquirePathLock } = await import(${JSON.stringify(lockModule)});
       await acquirePathLock(${JSON.stringify(root)}, ${JSON.stringify(path.join(root, 'work'))});
       console.log('held'); setInterval(() => {}, 1000);`,
    ]);
    const ended = new Promise((resolve) => holder.once('exit', resolve));
    try {
      await new Promise((resolve, reject) => {
        holder.stdout.once('data', resolve);
        holder.once('exit', () => reject(new Error('the holder stopped')));
      });
      assert.equal(await updateColdHarvest(options), EXIT.setup, root);
      assert.match(f.lines.at(-1)!, /still working on this computer\. Let it finish, or pause it with Ctrl\+C/);
      await writeUpdateNotice(f.state, { release: '0.1.34', askedOn: null });
      assert.equal(await offerUpdate(options), null);
      assert.doesNotMatch(f.lines.at(-1)!, /Update now/);
    } finally {
      holder.kill('SIGKILL');
      await ended;
    }
    assert.equal(await workOpenHere(f.state, f.context.env), false, root);
  }
});

test('a command does not start while an update is under way, and an update waits for every command', async (t) => {
  const f = await setup(t);
  const env = { PATH: process.env.PATH, XDG_STATE_HOME: path.join(f.root, 'xdg'), HOME: f.root };
  const state = path.dirname(launchJournalRoot(env, f.context.profile));
  // Before anything is saved there is no folder, and none is made.
  await (await registerCommand(state))!();
  await assert.rejects(fs.stat(state));
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  const release = await registerCommand(state);
  assert.equal((await fs.readdir(path.join(state, 'command-locks'))).length, 1);
  await release!();
  assert.deepEqual(await fs.readdir(path.join(state, 'command-locks')), []);
  const lockModule = new URL('../src/persistence/path-lock.ts', import.meta.url).href;
  const root = path.join(state, 'update-locks');
  const holder = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `const { acquirePathLock } = await import(${JSON.stringify(lockModule)});
     await acquirePathLock(${JSON.stringify(root)}, ${JSON.stringify(path.join(root, 'update'))});
     console.log('held'); setInterval(() => {}, 1000);`,
  ]);
  const ended = new Promise((resolve) => holder.once('exit', resolve));
  try {
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    assert.equal(await registerCommand(state), null);
    assert.deepEqual(await fs.readdir(path.join(state, 'command-locks')), []);
    const cliPath = path.join(f.root, 'lib/node_modules/coldharvest/dist/cli.js');
    assert.equal(await updateColdHarvest({ ...f, state, signal, host: never, cliPath }), EXIT.setup);
    assert.match(f.lines.at(-1)!, /already being updated in another terminal/);
    const written = { stdout: '', stderr: '' };
    const stream = (name: 'stdout' | 'stderr') => ({ write: (text: string) => ((written[name] += text), true) });
    const context = { ...f.context, env, invocationCwd: f.root, stdout: stream('stdout'), stderr: stream('stderr') };
    assert.equal(await run(['go', '--json'], context as unknown as CliContext), EXIT.setup);
    assert.match(written.stderr, /being updated in another terminal/);
    assert.equal(JSON.parse(written.stdout).outcome, 'needs_setup');
  } finally {
    holder.kill('SIGKILL');
    await ended;
  }
  await (await registerCommand(state))!();
});

test('the question: once a day, only for a newer release, and "No" is quiet until the next day', async (t) => {
  const f = await setup(t);
  const cliPath = path.join(f.root, 'lib/node_modules/coldharvest/dist/cli.js');
  const monday = new Date(2026, 11, 28, 9);
  const options = { ...f, signal, host: never, cliPath, now: monday };
  assert.equal(await offerUpdate(options), null);
  await writeUpdateNotice(f.state, { release: '0.1.33', askedOn: null });
  assert.equal(await offerUpdate(options), null);
  assert.deepEqual(f.lines, []);

  // A reply names it: the line is said, and the next command asks.
  assert.equal(await noteNewerRelease(f.state, '0.1.34', monday), true);
  f.answers.push(false);
  assert.equal(await offerUpdate(options), null);
  assert.deepEqual(f.lines, [
    '? ColdHarvest 0.1.34 is out; you have 0.1.33. Update now?',
    'Not updated. Run ch update when you want it.',
  ]);
  assert.deepEqual(await readUpdateNotice(f.state), { release: '0.1.34', askedOn: localDay(monday) });
  assert.equal(await offerUpdate({ ...options, now: new Date(2026, 11, 28, 23, 59) }), null);
  assert.equal(await noteNewerRelease(f.state, '0.1.34', monday), false);
  assert.equal(await noteNewerRelease(f.state, '0.1.35', monday), false);
  assert.equal(f.lines.length, 2);
  const tuesday = new Date(2026, 11, 29, 0, 1);
  assert.equal(await noteNewerRelease(f.state, null, tuesday), true);
  // Closed without an answer: asked, so not again today.
  assert.equal(await offerUpdate({ ...options, now: tuesday }), null);
  assert.equal(await offerUpdate({ ...options, now: tuesday }), null);
  assert.deepEqual(f.lines.slice(2), ['? ColdHarvest 0.1.35 is out; you have 0.1.33. Update now?']);
  // Nothing npm cannot update is asked about, and a file someone damaged asks nothing.
  const wednesday = new Date(2026, 11, 30);
  const npx = { ...f.context, commandName: 'npx coldharvest' as const };
  assert.equal(await offerUpdate({ ...options, context: npx, now: wednesday }), null);
  await fs.writeFile(path.join(f.state, 'update-notice.json'), '{"release":"9.9.9 && x"}', { mode: 0o600 });
  assert.equal(await offerUpdate({ ...options, now: wednesday }), null);
  assert.equal(f.lines.length, 3);
});

test('Yes updates and ends the command; no question without a terminal or with --yes', async (t) => {
  const f = await setup(t);
  const env = { PATH: process.env.PATH, XDG_STATE_HOME: path.join(f.root, 'xdg'), HOME: f.root };
  const modules = path.join(f.root, 'lib/node_modules');
  const cliPath = path.join(modules, 'coldharvest/dist/cli.js');
  await fs.mkdir(path.dirname(cliPath), { recursive: true });
  const state = path.dirname(launchJournalRoot(env, f.context.profile));
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  await writeUpdateNotice(state, { release: '0.1.34', askedOn: null });
  const asking: number[] = [];
  const invoke = async (argv: string[], terminal: boolean, key: string | null) => {
    const stdin = Object.assign(new PassThrough(), { isTTY: terminal, setRawMode: () => stdin });
    let output = '';
    const stream = Object.assign(new PassThrough(), { isTTY: terminal, columns: 100, rows: 40 });
    stream.on('data', (bytes) => {
      output += bytes;
      if (key && String(bytes).includes('Update now?')) {
        // The command is registered while it asks, so no update in another terminal replaces its files meanwhile.
        asking.push(readdirSync(path.join(state, 'command-locks')).length);
        setTimeout(() => stdin.write(key), 20);
      }
    });
    const installed: string[] = [];
    let version = '0.1.33';
    const context: CliContext = { ...f.context, env, invocationCwd: f.root, stdin, stdout: stream, stderr: stream };
    const code = await run(argv, context, {
      // Stops the command itself before it does anything.
      signal: AbortSignal.abort(),
      update: {
        cliPath,
        host: {
          ...never,
          read: async (argv) => ({
            code: 0,
            stdout: argv[1] === 'root' ? modules : argv[1] === 'view' ? '0.1.34' : version,
          }),
          run: async (argv) => {
            installed.push(argv.join(' '));
            version = '0.1.34';
            return { code: 0, error: null };
          },
        },
      },
    }).catch((error: Error) => error);
    return { code, output, installed };
  };
  for (const [argv, terminal] of [
    [['go'], false],
    [['go', '--yes'], true],
    [['run', '7', '--yes'], true],
    [['--version'], true],
  ] as const) {
    const quiet = await invoke([...argv], terminal, null);
    assert.doesNotMatch(quiet.output, /Update now/, argv.join(' '));
    assert.deepEqual(quiet.installed, []);
  }
  assert.equal((await readUpdateNotice(state)).askedOn, null);
  assert.deepEqual(asking, []);
  const updated = await invoke(['go'], true, 'y');
  assert.equal(updated.code, EXIT.ok);
  assert.deepEqual(updated.installed, ['npm install --global coldharvest@0.1.34']);
  assert.match(updated.output, /ColdHarvest is now 0\.1\.34/);
  assert.match(updated.output, /Now run your command again\./);
  assert.equal(asking[0], 1);
  assert.deepEqual(await fs.readdir(path.join(state, 'command-locks')), []);
});
