// Helpers of the live-backend target. The target itself runs only on the owner's request
// (`pnpm test:live`) against a real backend; tests never contact one.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  checkoutIdentity,
  interpretLogin,
  listening,
  privateParent,
  removeStaleScratch,
} from '../scripts/live-check.mts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-live-check-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('a listening port is detected, a closed one is not', async (t) => {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  assert.equal(await listening('127.0.0.1', port), true);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  t.after(() => undefined);
  assert.equal(await listening('127.0.0.1', port), false);
});

test('checkout identity records the commit and flags uncommitted changes', () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8', env });
  git('init', '-q');
  fs.writeFileSync(path.join(tmp, 'file.txt'), 'one\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'one');
  const head = git('rev-parse', 'HEAD').stdout.trim();
  assert.equal(checkoutIdentity(tmp), head);
  fs.writeFileSync(path.join(tmp, 'file.txt'), 'two\n');
  assert.equal(checkoutIdentity(tmp), `${head} plus uncommitted changes`);
  assert.match(checkoutIdentity(path.join(tmp, 'missing')), /not a Git checkout/);
});

test('a client the 30-second limit had to stop is a failure, not an interruption', () => {
  const timedOut = Object.assign(new Error('spawnSync coldharvest ETIMEDOUT'), { code: 'ETIMEDOUT' });
  assert.deepEqual(interpretLogin({ status: null, signal: 'SIGTERM', stdout: '', error: timedOut }), {
    code: 1,
    line: 'LIVE_LOGIN_FAIL: the installed command did not finish (spawnSync coldharvest ETIMEDOUT).',
  });
  assert.equal(interpretLogin({ status: 0, signal: null, stdout: 'Development receipt saved.\n' }).code, 0);
  assert.equal(
    interpretLogin({ status: 0, signal: null, stdout: 'something else\n' }).code,
    1,
    'exit 0 alone is not a receipt'
  );
  assert.equal(interpretLogin({ status: 4, signal: null, stdout: 'Could not connect\n' }).code, 1);
});

test('only run directories of processes that are gone are removed as leftovers', () => {
  const parent = privateParent(path.join(tmp, 'scratch parent'));
  const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid; // a process that has exited
  for (const name of [`${gone}-abcDEF`, `${process.pid}-ghiJKL`, 'unrelated', '0-zzzzzz', `${gone}-notes.md`]) {
    fs.mkdirSync(path.join(parent, name, 'inner'), { recursive: true });
  }
  fs.writeFileSync(path.join(parent, `${gone}-file01`), 'a file, not a run directory');
  fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(parent, `${gone}-link01`));
  assert.deepEqual(removeStaleScratch(parent), [`${gone}-abcDEF`]);
  assert.deepEqual(
    fs.readdirSync(parent).sort(),
    [`${process.pid}-ghiJKL`, '0-zzzzzz', 'unrelated', `${gone}-notes.md`, `${gone}-file01`, `${gone}-link01`].sort()
  );
});

test('the scratch parent must be a private directory of this user', { skip: process.platform === 'win32' }, () => {
  const fresh = privateParent(path.join(tmp, 'fresh parent'));
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
  const open = path.join(tmp, 'open parent');
  fs.mkdirSync(open, { mode: 0o755 });
  fs.chmodSync(open, 0o755);
  assert.throws(() => privateParent(open), /other users can access it/);
  const target = path.join(tmp, 'real target');
  fs.mkdirSync(target, { mode: 0o700 });
  const link = path.join(tmp, 'linked parent');
  fs.symlinkSync(target, link);
  assert.throws(() => privateParent(link), /not a plain directory/);
});

test('a leftover that another run removes during the sweep is treated as cleaned up', (t) => {
  const parent = privateParent(path.join(tmp, 'racing parent'));
  const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  const raced = path.join(parent, `${gone}-racedX`);
  fs.mkdirSync(raced);
  const lstat = fs.lstatSync.bind(fs);
  // Simulate a concurrent sweep deleting the directory between the listing and this run's check.
  t.mock.method(fs, 'lstatSync', (target: fs.PathLike) => {
    if (String(target) === raced) fs.rmSync(raced, { recursive: true, force: true });
    return lstat(target);
  });
  assert.deepEqual(removeStaleScratch(parent), []);
  t.mock.restoreAll();
  assert.equal(fs.existsSync(raced), false);
});
