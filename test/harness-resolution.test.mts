// c#153: setup, route checks, preparation and dispatch run the same harness program, resolved as setup resolves it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unreplaceableAncestors } from '../src/providers/storage.ts';
import { SubscriptionExecutor } from '../src/providers/subscription.ts';
import { launchProfile, nativeBinaries } from './helpers/launch-native.mts';

const signal = () => new AbortController().signal;

/** A project-local `codex`, `claude` and `node` (as `npx` or a package script puts first on PATH) that record any run. */
async function projectLocal(root: string) {
  const local = path.join(root, 'project', 'node_modules', '.bin');
  const ran = path.join(root, 'project-local-ran');
  await fs.mkdir(local, { recursive: true });
  // `node` too: an npm-installed harness's launcher starts `node` from PATH, which must not be the project's.
  for (const name of ['codex', 'claude', 'node']) {
    await fs.writeFile(path.join(local, name), `#!/bin/sh\necho "$0" >> '${ran}'\necho "${name} 9.9.9"\n`);
    await fs.chmod(path.join(local, name), 0o700);
  }
  return { local, ran };
}

test('under npx, probes and profile checks run the participant-installed harness, never a project-local one', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-harness-resolution-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const native = await nativeBinaries(root);
  await native.setScenario({});
  const installed = path.dirname(native.binaries.codex);
  const { local, ran } = await projectLocal(root);
  // The installed copy, named by its path, is the reference.
  const reference = new SubscriptionExecutor({
    root: path.join(root, 'reference'),
    env: native.env,
    binaries: native.binaries,
    reserveSpace: native.reserveSpace,
  });
  const expected = {
    openai: await reference.harnessVersion('openai', signal()),
    anthropic: await reference.harnessVersion('anthropic', signal()),
  };
  assert.ok(expected.openai && expected.anthropic, JSON.stringify(expected));
  // The default executables, with the project's `node_modules/.bin` and a relative entry ahead of the installed one.
  // An absolute entry that links into a package bin is one too.
  const alias = path.join(root, 'alias-bin');
  await fs.symlink(local, alias);
  const env = {
    ...native.env,
    PATH: [alias, local, 'node_modules/.bin', installed, process.env.PATH].join(path.delimiter),
  };
  const executor = new SubscriptionExecutor({ root: path.join(root, 'npx'), env, reserveSpace: native.reserveSpace });
  for (const provider of ['openai', 'anthropic'] as const) {
    assert.equal(await executor.harnessVersion(provider, signal()), expected[provider]);
    assert.deepEqual(await executor.harnessStatus(provider, signal()), {
      installed: true,
      version: expected[provider],
    });
    // A profile check prepares the harness as a task would, and passes: the installed program answered it.
    const profile = launchProfile('novelty', provider);
    await native.setScenario({ model: profile.model.modelId, effort: profile.model.effort });
    await executor.checkProfiles([profile as never], signal());
  }
  await assert.rejects(fs.stat(ran), { code: 'ENOENT' });
});

test('a harness found only in a package bin is reported missing, and nothing there is run', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-harness-resolution-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const native = await nativeBinaries(root);
  await native.setScenario({});
  const { local, ran } = await projectLocal(root);
  const executor = new SubscriptionExecutor({
    root: path.join(root, 'npx'),
    env: { ...native.env, PATH: local },
    reserveSpace: native.reserveSpace,
  });
  for (const provider of ['openai', 'anthropic'] as const) {
    assert.deepEqual(await executor.harnessStatus(provider, signal()), { installed: false });
    assert.equal(await executor.harnessVersion(provider, signal()), null);
  }
  await assert.rejects(fs.stat(ran), { code: 'ENOENT' });
});

test('the harness probe folder must be private to this account: not a link, not shared', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-harness-resolution-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const native = await nativeBinaries(root);
  await native.setScenario({});
  const probe = (directory: string) =>
    new SubscriptionExecutor({
      root: directory,
      env: native.env,
      binaries: native.binaries,
      reserveSpace: native.reserveSpace,
    });
  const shared = path.join(root, 'shared');
  await fs.mkdir(shared, { mode: 0o755 });
  await fs.chmod(shared, 0o755);
  await assert.rejects(probe(shared).harnessStatus('openai', signal()), { kind: 'storage' });
  assert.equal(await probe(shared).harnessVersion('openai', signal()), null);
  const target = path.join(root, 'target');
  await fs.mkdir(target, { mode: 0o700 });
  await fs.symlink(target, path.join(root, 'linked'));
  await assert.rejects(probe(path.join(root, 'linked')).harnessStatus('openai', signal()), { kind: 'storage' });
  // A private folder of its own is created and used.
  assert.equal((await probe(path.join(root, 'own')).harnessStatus('openai', signal())).installed, true);
});

test('#156: the probe folder is used only when no folder above it is open to another account', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-ancestors-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const probe = path.join(base, 'state', 'harness-probe');
  await fs.mkdir(probe, { recursive: true, mode: 0o700 });
  await unreplaceableAncestors(probe);
  // Others may write to a folder above: they could rename the probe folder away and put their own there.
  const parent = path.dirname(probe);
  await fs.chmod(parent, 0o777);
  await assert.rejects(unreplaceableAncestors(probe), /replaceable/);
  // Group write: refused for a group others share, allowed for this account's own private group (as umask 002 makes).
  await fs.chmod(parent, 0o775);
  const shared = (process.getgroups?.() ?? []).find((gid) => gid !== process.getgid?.());
  if (shared !== undefined) {
    await fs.chown(parent, process.getuid!(), shared);
    await assert.rejects(unreplaceableAncestors(probe), /replaceable/);
    await fs.chown(parent, process.getuid!(), process.getgid!());
  }
  const own = (await fs.readFile('/etc/group', 'utf8').catch(() => ''))
    .split('\n')
    .some((line) => line === `${os.userInfo().username}:x:${process.getgid?.()}:`);
  if (own) await unreplaceableAncestors(probe);
  else await assert.rejects(unreplaceableAncestors(probe), /replaceable/);
  // With the sticky bit (as /tmp has), entries are renamed only by their owner.
  await fs.chmod(path.dirname(probe), 0o1777);
  await unreplaceableAncestors(probe);
});
