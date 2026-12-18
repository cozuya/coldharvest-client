import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v1';
import {
  checkSandboxReadback,
  checkShellEnvironment,
  codexCommandVariables,
  codexComputationControls,
  codexSandboxFilesystem,
  codexSolvePermissionProfile,
  hasCodexComputationControls,
  prepareSandboxRuntimeRoot,
  prepareCodexRunIndex,
  resolveCodexControls,
  resolveSandboxFilesystem,
  tomlValue,
} from '../src/providers/codex-sandbox.ts';
import { checkCodexHome, codexArgs, codexConfigArgs, codexHomeCapability } from '../src/providers/codex.ts';
import * as fs from 'node:fs/promises';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import {
  claudeSandboxFilesystem,
  claudeSandboxSettings,
  resolveClaudeSandbox,
  retireRuntime,
} from '../src/providers/claude-sandbox.ts';
import {
  codexBuiltInWebControls,
  codexRuntimeControls,
  codexRuntimeControlsFor,
  codexRuntimeInstructions,
  codexRuntimeInstructionsBefore,
  hasCodexRuntimeControls,
} from '../src/providers/codex-runtime.ts';
import { ProviderError, sandboxRefused } from '../src/providers/types.ts';
import { runIndexData, runIndexLink, runIndexLockName, runIndexName } from '../src/persistence/run-index-file.ts';

const locations = {
  executions: '/state/coldharvest/local-development/evidence/a/i/executions',
  scratchRoot: '/state/coldharvest/local-development/evidence/a/i/scratch',
  scratch: '/state/coldharvest/local-development/evidence/a/i/scratch/e',
  runtimeRoot: '/fixture-tmp/coldharvest-1000',
};
const capability = (detail: string) => (error: unknown) =>
  error instanceof ProviderError && error.kind === 'unsupported_capability' && error.detail === detail;

test('both lanes can establish one private runtime root before sandbox launch; unsafe roots are refused', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'coldharvest-runtime-root-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'runtime');
  assert.deepEqual(await Promise.all([prepareSandboxRuntimeRoot(root), prepareSandboxRuntimeRoot(root)]), [root, root]);
  assert.equal((await fs.lstat(root)).mode & 0o777, 0o700);
  const retained = path.join(root, 'retained');
  await fs.writeFile(retained, 'synthetic retained runtime');
  await prepareSandboxRuntimeRoot(root);
  assert.equal(await fs.readFile(retained, 'utf8'), 'synthetic retained runtime');
  const unsafe = path.join(base, 'unsafe');
  await fs.symlink(root, unsafe);
  const storage = (error: unknown) => error instanceof ProviderError && error.kind === 'storage';
  await assert.rejects(prepareSandboxRuntimeRoot(unsafe), storage);
  await fs.rm(unsafe);
  await fs.writeFile(unsafe, 'not a directory');
  await assert.rejects(prepareSandboxRuntimeRoot(unsafe), storage);
  await fs.chmod(root, 0o755);
  await assert.rejects(prepareSandboxRuntimeRoot(root), storage);
});

test('Codex masks the run index and staging root even for previously prepared controls', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'coldharvest-sandbox-index-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const index = path.join(home, runIndexName);
  const staging = path.join(home, runIndexLockName);
  const control = `permissions.${codexSolvePermissionProfile}.filesystem`;
  const acknowledged = canonicalTransportJson(codexComputationControls);
  assert.equal(Object.hasOwn(codexSandboxFilesystem, `<home>/${runIndexLockName}`), false);
  const launched = resolveCodexControls(codexComputationControls, locations, { HOME: home });
  const resolved = launched[control] as Record<string, unknown>;
  assert.equal(resolved[staging], 'deny');
  assert.equal(canonicalTransportJson(codexComputationControls), acknowledged);

  await Promise.all([prepareCodexRunIndex(home), prepareCodexRunIndex(home)]);
  await assert.rejects(fs.access(index), { code: 'ENOENT' });
  assert.equal((await fs.stat(staging)).mode & 0o777, 0o700);
  await fs.writeFile(index, 'synthetic retained index', { mode: 0o600 });
  await prepareCodexRunIndex(home);
  assert.equal(await fs.readlink(index), runIndexLink);
  assert.equal((await fs.stat(runIndexData(index))).mode & 0o777, 0o600);
  assert.equal(await fs.readFile(index, 'utf8'), 'synthetic retained index');
  await fs.unlink(index);
  await fs.symlink(runIndexData(index), index);
  await assert.rejects(
    prepareCodexRunIndex(home),
    (error) => error instanceof ProviderError && error.kind === 'storage'
  );
});

test('sandbox tokens resolve from the launch environment; the input binds only tokens', () => {
  const resolved = resolveSandboxFilesystem(codexSandboxFilesystem, locations, {
    HOME: '/fixture-home/u',
    XDG_STATE_HOME: '/state',
    CODEX_HOME: '/opt/codex-home',
    XDG_CONFIG_HOME: 'relative-is-ignored',
  });
  assert.equal(resolved['/'], 'read');
  assert.equal(resolved[locations.scratch], 'write');
  // Evidence and other scratch inside the denied state root are hidden by it: bwrap refuses an
  // existing denied path nested in a denied parent, so only the parent is listed.
  assert.equal(resolved[locations.executions], undefined);
  assert.equal(resolved[locations.scratchRoot], undefined);
  for (const denied of [
    '/state/coldharvest',
    '/fixture-home/u/.config/coldharvest',
    '/opt/codex-home',
    '/fixture-home/u/.claude',
    '/fixture-home/u/.claude.json',
    '/fixture-home/u/.ssh',
    '/fixture-home/u/.config/gh',
  ])
    assert.equal(resolved[denied], 'deny', denied);
  assert.equal(Object.values(resolved).filter((access) => access === 'write').length, 1);
  // Defaults: HOME-relative state and native homes; evidence outside that state root stays listed.
  const defaults = resolveSandboxFilesystem(codexSandboxFilesystem, locations, { HOME: '/fixture-home/u' });
  assert.equal(defaults['/fixture-home/u/.local/state/coldharvest'], 'deny');
  assert.equal(defaults['/fixture-home/u/.codex'], 'deny');
  assert.equal(defaults[locations.executions], 'deny');
  assert.equal(defaults[locations.scratchRoot], 'deny');
  const nested = resolveSandboxFilesystem(codexSandboxFilesystem, locations, {
    HOME: '/fixture-home/u',
    CODEX_HOME: '/fixture-home/u/.ssh/codex',
  });
  assert.equal(nested['/fixture-home/u/.ssh'], 'deny');
  assert.equal(nested['/fixture-home/u/.ssh/codex'], undefined);
  assert(!canonicalTransportJson(codexComputationControls).includes('/home/'));
});

test('an ambiguous or unsafe sandbox layout fails closed before any native process', () => {
  assert.throws(
    () => resolveSandboxFilesystem(codexSandboxFilesystem, locations, {}),
    capability('home directory for sandbox read confinement')
  );
  assert.throws(
    () =>
      resolveSandboxFilesystem(codexSandboxFilesystem, locations, { HOME: '/home/u', CODEX_HOME: locations.scratch }),
    capability('unambiguous sandbox filesystem layout')
  );
  assert.throws(
    () =>
      resolveSandboxFilesystem(codexSandboxFilesystem, locations, {
        HOME: '/home/u',
        CLAUDE_CONFIG_DIR: path.join(locations.scratch, 'nested'),
      }),
    capability('unambiguous sandbox filesystem layout')
  );
  assert.throws(
    () => resolveSandboxFilesystem({ ...codexSandboxFilesystem, '<unknown>': 'deny' }, locations, { HOME: '/home/u' }),
    capability('sandbox filesystem location')
  );
  assert.throws(
    () => resolveSandboxFilesystem({ ...codexSandboxFilesystem, '<scratch>': 'read' }, locations, { HOME: '/home/u' }),
    capability('writable sandbox scratch directory')
  );
  assert.throws(
    () => resolveCodexControls(codexComputationControls, null, { HOME: '/home/u' }),
    capability('sandbox scratch directory')
  );
});

test('the permission profile renders as a TOML inline table; other controls keep their exact rendering', () => {
  assert.equal(
    tomlValue({ '/a "b"\\c': 'read', '/d\u007f': 'deny' }),
    '{"/a \\"b\\"\\\\c" = "read", "/d\\u007f" = "deny"}'
  );
  const controls = { ...codexRuntimeControls, ...codexComputationControls };
  const launched = resolveCodexControls(controls, locations, { HOME: '/home/u' });
  const args = codexConfigArgs(launched, true);
  const filesystem = args.find((arg) => arg.startsWith(`permissions.${codexSolvePermissionProfile}.filesystem=`))!;
  assert(filesystem.includes(`"${locations.scratch}" = "write"`));
  assert(filesystem.endsWith('}'));
  assert(!args.some((arg) => arg.startsWith('sandbox_mode=')));
  for (const control of [
    'features.shell_tool=true',
    'allow_login_shell=false',
    'shell_environment_policy.inherit="core"',
    // Issue 28 B04: commands inherit only core variables plus the compile-cache switch.
    'shell_environment_policy.set={"NODE_DISABLE_COMPILE_CACHE" = "1"}',
  ])
    assert(args.includes(control), control);
  // Pre-C03 rendering is unchanged for every role without computation: JSON scalars and arrays.
  for (const value of [{}, codexRuntimeControls]) {
    const legacy = codexArgs(value, true);
    assert(legacy.includes('sandbox_mode="read-only"') && legacy.includes('features.shell_tool=false'));
    for (let i = 2; i < legacy.length; i += 2) {
      const position = legacy[i + 1]!.indexOf('=');
      assert.equal(legacy[i + 1]!.slice(position + 1), JSON.stringify(JSON.parse(legacy[i + 1]!.slice(position + 1))));
    }
  }
  assert(hasCodexComputationControls(controls, 'gpt-6-astra'));
  assert(!hasCodexComputationControls(codexRuntimeControls, 'gpt-6-astra'));
  assert(
    !hasCodexComputationControls(
      { ...controls, 'features.code_mode.direct_only_tool_namespaces': ['web'] },
      'gpt-6-astra'
    )
  );
  // #42: a model with a reserved web.run has its own exact controls; neither model accepts the other's.
  assert(!hasCodexComputationControls(controls, 'gpt-6.2-astra'));
});

test('profile readback must equal the requested table exactly', () => {
  const launched = resolveCodexControls({ ...codexRuntimeControls, ...codexComputationControls }, locations, {
    HOME: '/home/u',
  });
  const filesystem = launched[`permissions.${codexSolvePermissionProfile}.filesystem`] as Record<string, string>;
  const readback = (profile: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    default_permissions: codexSolvePermissionProfile,
    permissions: {
      [codexSolvePermissionProfile]: {
        description: null,
        extends: null,
        workspace_roots: null,
        filesystem: { glob_scan_max_depth: null, ...filesystem },
        network: { enabled: false, proxy_url: null },
        ...profile,
      },
    },
    ...extra,
  });
  checkSandboxReadback(readback({}), launched);
  const refused = capability(`config control permissions.${codexSolvePermissionProfile} (sandbox permission profile)`);
  for (const changed of [
    readback({ filesystem: { ...filesystem, '/srv': 'write' } }),
    readback({ filesystem: { ...filesystem, [locations.executions]: 'read' } }),
    readback({ extends: ':workspace' }),
    readback({ network: { enabled: false, domains: { 'example.com': 'allow' } } }),
    readback({ network: { enabled: true } }),
    readback({}, { default_permissions: ':workspace' }),
    { default_permissions: codexSolvePermissionProfile },
  ])
    assert.throws(() => checkSandboxReadback(changed, launched), refused);
});

test('tool credential stores follow their own configuration variables as well as the defaults', () => {
  const relocated = resolveSandboxFilesystem(codexSandboxFilesystem, locations, {
    HOME: '/fixture-home/u',
    CODEX_HOME: '/opt/codex-home',
    CLAUDE_CONFIG_DIR: '/opt/claude',
  });
  for (const denied of ['/opt/codex-home', '/fixture-home/u/.codex', '/opt/claude', '/fixture-home/u/.claude'])
    assert.equal(relocated[denied], 'deny', denied);
  const xdg = resolveSandboxFilesystem(codexSandboxFilesystem, locations, {
    HOME: '/fixture-home/u',
    XDG_CONFIG_HOME: '/fixture-home/u/cfg',
  });
  for (const denied of [
    '/fixture-home/u/cfg/gh',
    '/fixture-home/u/.config/gh',
    '/fixture-home/u/.config/gcloud',
    '/fixture-home/u/cfg/coldharvest',
  ])
    assert.equal(xdg[denied], 'deny', denied);
  const explicit = resolveSandboxFilesystem(codexSandboxFilesystem, locations, {
    HOME: '/fixture-home/u',
    GH_CONFIG_DIR: '/srv/gh',
    CLOUDSDK_CONFIG: '/srv/gcloud',
  });
  for (const denied of ['/srv/gh', '/srv/gcloud', '/fixture-home/u/.config/gh', '/fixture-home/u/.config/gcloud'])
    assert.equal(explicit[denied], 'deny', denied);
});

test('inherited command variables or shell profiles are refused; restrictive filters are allowed', () => {
  const policy = (extra: Record<string, unknown>) => ({
    shell_environment_policy: {
      inherit: 'core',
      ignore_default_excludes: null,
      exclude: null,
      set: null,
      include_only: null,
      filters: null,
      experimental_use_profile: null,
      ...extra,
    },
  });
  checkShellEnvironment(policy({}));
  checkShellEnvironment(
    policy({
      set: {},
      exclude: ['*TOKEN*'],
      include_only: ['PATH', 'NODE_DISABLE_COMPILE_CACHE'],
      ignore_default_excludes: false,
    })
  );
  // The client's own compile-cache switch (issue 28 B04) is the only permitted assignment.
  checkShellEnvironment(policy({ set: { NODE_DISABLE_COMPILE_CACHE: '1' } }));
  // Codex applies include_only after `set`: an allowlist must keep the client's variable (exclude runs first).
  for (const include_only of [
    ['PATH', 'NODE_DISABLE_COMPILE_CACHE'],
    ['PATH', 'node_*'],
    ['NODE_DISABLE_COMPILE_CACH?'],
    [],
  ])
    checkShellEnvironment(policy({ set: { NODE_DISABLE_COMPILE_CACHE: '1' }, include_only, exclude: ['NODE_*'] }));
  const refused = capability('config control shell_environment_policy (inherited command variables)');
  for (const extra of [
    { set: { API_TOKEN: 'x' } },
    { set: { NODE_DISABLE_COMPILE_CACHE: '1', API_TOKEN: 'x' } },
    { set: { NODE_DISABLE_COMPILE_CACHE: '0' } },
    { set: { NODE_COMPILE_CACHE: '/tmp/cache' } },
    { set: { NODE_DISABLE_COMPILE_CACHE: '1' }, include_only: ['PATH', 'HOME', 'TMPDIR'] },
    { set: { NODE_DISABLE_COMPILE_CACHE: '1' }, include_only: ['NODE_[D]ISABLE_COMPILE_CACHE'] },
    { set: { NODE_DISABLE_COMPILE_CACHE: '1' }, include_only: 'NODE_DISABLE_COMPILE_CACHE' },
    { set: ['NODE_DISABLE_COMPILE_CACHE'] },
    { experimental_use_profile: true },
    { ignore_default_excludes: true },
    { filters: [{ pattern: 'X' }] },
    { inherit: 'all' },
  ])
    assert.throws(() => checkShellEnvironment(policy(extra)), refused, JSON.stringify(extra));
  assert.throws(() => checkShellEnvironment({}), refused);
});

test('Claude Code sandbox: HOME denied, only scratch and its own runtime readable and writable', () => {
  const runtime = '/fixture-tmp/coldharvest-1000/r-abc';
  const resolved = resolveClaudeSandbox(
    { ...locations, runtime },
    { HOME: '/fixture-home/u', CODEX_HOME: '/opt/codex-home' }
  );
  const settings = claudeSandboxSettings(resolved) as Record<string, any>;
  assert.deepEqual(
    [
      settings.enabled,
      settings.failIfUnavailable,
      settings.allowUnsandboxedCommands,
      settings.autoAllowBashIfSandboxed,
    ],
    [true, true, false, true]
  );
  assert.deepEqual(settings.excludedCommands, []);
  assert.deepEqual(settings.network, { allowedDomains: [], strictAllowlist: true });
  assert.deepEqual(settings.filesystem.allowWrite, [locations.scratch, runtime]);
  assert.deepEqual(settings.filesystem.allowRead, settings.filesystem.allowWrite);
  // Other lanes' runtimes, relocated homes and state outside HOME are denied; HOME covers the rest.
  for (const denied of [
    '/fixture-home/u',
    '/fixture-tmp/coldharvest-1000',
    '/opt/codex-home',
    locations.executions,
    locations.scratchRoot,
  ])
    assert(settings.filesystem.denyRead.includes(denied), denied);
  assert(!settings.filesystem.denyRead.includes('/fixture-home/u/.config/coldharvest'));
  // The acknowledged input binds tokens only.
  const tokens = claudeSandboxSettings(claudeSandboxFilesystem) as Record<string, any>;
  assert.deepEqual(tokens.filesystem.allowWrite, ['<scratch>', '<runtime>']);
  assert(tokens.filesystem.denyRead.every((entry: string) => entry.startsWith('<')));
  assert.throws(
    () => resolveClaudeSandbox(locations, { HOME: '/fixture-home/u' }),
    capability('sandbox runtime directory')
  );
  assert.throws(
    () =>
      resolveClaudeSandbox(
        { ...locations, runtime: '/fixture-home/u/r' },
        { HOME: '/fixture-home/u', CODEX_HOME: '/fixture-home/u/r/x' }
      ),
    capability('unambiguous sandbox filesystem layout')
  );
});

test('Claude denies both overridden and fallback GitHub credential directories outside HOME', () => {
  const resolved = resolveClaudeSandbox(
    { ...locations, runtime: '/tmp/coldharvest-1000/r-check' },
    {
      HOME: '/home/u',
      XDG_CONFIG_HOME: '/srv/config',
      GH_CONFIG_DIR: '/srv/gh-override',
    }
  );
  assert.equal(resolved['/srv/config/gh'], 'deny');
  assert.equal(resolved['/srv/gh-override'], 'deny');
});

test('a sandbox location containing glob syntax fails closed for both harnesses', () => {
  for (const env of [{ HOME: '/home/u[1]' }, { HOME: '/home/u', CODEX_HOME: '/opt/codex*' }, { HOME: '/home/{u}' }]) {
    assert.throws(
      () => resolveSandboxFilesystem(codexSandboxFilesystem, locations, env),
      capability('sandbox path without glob characters'),
      JSON.stringify(env)
    );
    assert.throws(
      () => resolveClaudeSandbox({ ...locations, runtime: '/tmp/coldharvest-1000/r-abc' }, env),
      capability('sandbox path without glob characters'),
      JSON.stringify(env)
    );
  }
});

test('Claude Code sandbox: a HOME of / is refused rather than denying the whole system', () => {
  assert.throws(
    () => resolveClaudeSandbox({ ...locations, runtime: '/tmp/coldharvest-1000/r-abc' }, { HOME: '/' }),
    capability('home directory for sandbox read confinement')
  );
});

test('runtime retirement never follows a swapped parent into denied files', {
  skip: process.platform !== 'linux' && process.platform !== 'darwin',
}, async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-retire-race-'));
  const runtime = path.join(base, 'runtime');
  const child = path.join(runtime, 'child');
  const outside = path.join(base, 'outside');
  const evidence = path.join(base, 'evidence');
  await fs.mkdir(child, { recursive: true });
  await fs.mkdir(outside);
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(child, 'value'), 'ordinary runtime evidence');
  await fs.writeFile(path.join(outside, 'value'), 'SYNTHETIC DENIED FILE');
  const lstat = filesystem.lstat;
  let swapped = false;
  filesystem.lstat = (async (...args: Parameters<typeof filesystem.lstat>) => {
    const info = await lstat(...args);
    if (!swapped && String(args[0]).endsWith('/value')) {
      swapped = true;
      await fs.rename(child, path.join(runtime, '.old-child'));
      await fs.symlink(outside, child);
    }
    return info;
  }) as typeof filesystem.lstat;
  syncBuiltinESMExports();
  try {
    await retireRuntime(runtime, evidence);
    assert(swapped);
    assert.equal(
      await fs.readFile(path.join(evidence, 'runtime', 'child', 'value'), 'utf8'),
      'ordinary runtime evidence'
    );
  } finally {
    filesystem.lstat = lstat;
    syncBuiltinESMExports();
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('a larger scratch plan keeps the runtime evidence limit and releases its temporary space', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-bounded-retire-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const source = path.join(base, 'source'),
    evidence = path.join(base, 'evidence');
  await fs.mkdir(source);
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(source, 'too-large'), 'a'.repeat(50));
  await fs.writeFile(path.join(source, 'result'), 'result');
  await retireRuntime(source, evidence, 16, undefined, true);
  assert.equal(await fs.readFile(path.join(evidence, 'runtime', 'result'), 'utf8'), 'result');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(evidence, 'runtime-omissions.json'), 'utf8')), {
    reason: 'retention_limit',
    bound: 16,
    files: 1,
    bytes: 50,
  });
  await assert.rejects(fs.stat(source), { code: 'ENOENT' });
});

test('runtime retirement copies links as links, and an incomplete copy keeps and records the runtime', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-retire-'));
  try {
    const runtime = path.join(base, 'runtime-src');
    const evidence = path.join(base, 'evidence');
    await fs.mkdir(path.join(runtime, 'claude-1000', 'tasks'), { recursive: true });
    await fs.mkdir(evidence);
    await fs.writeFile(path.join(runtime, 'claude-1000', 'tasks', 'a.output'), 'spool');
    await fs.symlink(evidence, path.join(runtime, 'claude-1000', 'link'));
    await retireRuntime(runtime, evidence);
    assert.equal(
      await fs.readFile(path.join(evidence, 'runtime', 'claude-1000', 'tasks', 'a.output'), 'utf8'),
      'spool'
    );
    assert((await fs.lstat(path.join(evidence, 'runtime', 'claude-1000', 'link'))).isSymbolicLink());
    await assert.rejects(fs.stat(runtime), { code: 'ENOENT' });

    const big = path.join(base, 'runtime-big');
    const other = path.join(base, 'evidence-big');
    await fs.mkdir(big);
    await fs.mkdir(other);
    await fs.writeFile(path.join(big, 'large.bin'), 'x'.repeat(64));
    await assert.rejects(
      retireRuntime(big, other, 16),
      (error) => error instanceof ProviderError && error.kind === 'storage'
    );
    assert.equal(await fs.readFile(path.join(big, 'large.bin'), 'utf8'), 'x'.repeat(64));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(other, 'runtime-retained.json'), 'utf8')), {
      retainedRuntime: big,
      copy: 'runtime.partial',
      complete: false,
    });
    await assert.rejects(fs.stat(path.join(other, 'runtime')), { code: 'ENOENT' });
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('a complete runtime copy whose original cannot be removed is recorded as complete, not partial', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-retire-ro-'));
  const runtime = path.join(base, 'runtime-src');
  const evidence = path.join(base, 'evidence');
  try {
    await fs.mkdir(path.join(runtime, 'locked'), { recursive: true });
    await fs.mkdir(evidence);
    await fs.writeFile(path.join(runtime, 'locked', 'f'), 'kept');
    const originalRemove = filesystem.rmdir;
    filesystem.rmdir = async (...args: Parameters<typeof filesystem.rmdir>) => {
      if (args[0] === runtime) throw Object.assign(new Error('synthetic removal failure'), { code: 'EACCES' });
      return originalRemove(...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(retireRuntime(runtime, evidence));
    } finally {
      filesystem.rmdir = originalRemove;
      syncBuiltinESMExports();
    }
    assert.equal(await fs.readFile(path.join(evidence, 'runtime', 'locked', 'f'), 'utf8'), 'kept');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(evidence, 'runtime-retained.json'), 'utf8')), {
      retainedRuntime: runtime,
      copy: 'runtime',
      complete: true,
    });
  } finally {
    await fs.chmod(path.join(runtime, 'locked'), 0o700).catch(() => {});
    await fs.chmod(path.join(evidence, 'runtime', 'locked'), 0o700).catch(() => {});
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('runtime retirement bounds empty-file and deep trees while preserving the source', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-retire-bounds-'));
  try {
    for (const shape of ['wide', 'deep']) {
      const runtime = path.join(base, shape);
      const evidence = path.join(base, shape + '-evidence');
      await fs.mkdir(runtime);
      await fs.mkdir(evidence);
      let leaf = runtime;
      if (shape === 'wide') {
        for (let index = 0; index < 4100; index++) await fs.writeFile(path.join(runtime, String(index)), '');
      } else {
        for (let index = 0; index < 40; index++) leaf = path.join(leaf, 'd');
        await fs.mkdir(leaf, { recursive: true });
        await fs.writeFile(path.join(leaf, 'data'), 'deep evidence');
      }
      await assert.rejects(retireRuntime(runtime, evidence), { kind: 'storage' });
      assert.equal(JSON.parse(await fs.readFile(path.join(evidence, 'runtime-retained.json'), 'utf8')).complete, false);
      await assert.rejects(fs.stat(path.join(evidence, 'runtime')), { code: 'ENOENT' });
      if (shape === 'wide') {
        assert.equal((await fs.readdir(runtime)).length, 4100);
        assert((await fs.readdir(path.join(evidence, 'runtime.partial'))).length < 4100);
      } else assert.equal(await fs.readFile(path.join(leaf, 'data'), 'utf8'), 'deep evidence');
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('runtime retirement accepts the full inventory entry and depth bounds', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-retire-exact-'));
  try {
    for (const shape of ['wide', 'deep']) {
      const runtime = path.join(base, shape),
        evidence = path.join(base, shape + '-evidence');
      await fs.mkdir(runtime);
      await fs.mkdir(evidence);
      let leaf = runtime;
      if (shape === 'wide') {
        for (let i = 0; i < 4096; i++) await fs.writeFile(path.join(runtime, String(i)), '');
      } else {
        for (let i = 0; i < 31; i++) leaf = path.join(leaf, 'd');
        await fs.mkdir(leaf, { recursive: true });
        await fs.writeFile(path.join(leaf, 'value'), 'deep evidence');
      }
      await retireRuntime(runtime, evidence);
      await assert.rejects(fs.stat(runtime), { code: 'ENOENT' });
      if (shape === 'wide') assert.equal((await fs.readdir(path.join(evidence, 'runtime'))).length, 4096);
      else
        assert.equal(
          await fs.readFile(path.join(evidence, 'runtime', path.relative(runtime, leaf), 'value'), 'utf8'),
          'deep evidence'
        );
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('runtime cleanup never unlinks through a swapped parent', {
  skip: process.platform !== 'linux' && process.platform !== 'darwin',
}, async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-retire-delete-'));
  const runtime = path.join(base, 'runtime'),
    child = path.join(runtime, 'child');
  const outside = path.join(base, 'outside'),
    evidence = path.join(base, 'evidence');
  await fs.mkdir(child, { recursive: true });
  await fs.mkdir(outside);
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(child, 'value'), 'retained');
  await fs.writeFile(path.join(outside, 'value'), 'SYNTHETIC DENIED FILE');
  const unlink = filesystem.unlink;
  let swapped = false;
  filesystem.unlink = async (...args: Parameters<typeof filesystem.unlink>) => {
    if (!swapped && String(args[0]).endsWith('/value')) {
      swapped = true;
      await fs.rename(child, path.join(runtime, '.old-child'));
      await fs.symlink(outside, child);
    }
    return unlink(...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(retireRuntime(runtime, evidence));
    assert(swapped);
    assert.equal(await fs.readFile(path.join(outside, 'value'), 'utf8'), 'SYNTHETIC DENIED FILE');
    assert.equal(await fs.readFile(path.join(evidence, 'runtime/child/value'), 'utf8'), 'retained');
    assert.equal(JSON.parse(await fs.readFile(path.join(evidence, 'runtime-retained.json'), 'utf8')).complete, true);
  } finally {
    filesystem.unlink = unlink;
    syncBuiltinESMExports();
    await fs.rm(base, { recursive: true, force: true });
  }
});

for (const failure of ['none', 'file', 'directory', 'rename'] as const)
  test(`runtime retirement flushes replacement evidence before removal (${failure})`, async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-retire-sync-'));
    const runtime = path.join(base, 'runtime'),
      evidence = path.join(base, 'evidence');
    await fs.mkdir(path.join(runtime, 'nested'), { recursive: true });
    await fs.mkdir(evidence);
    await fs.writeFile(path.join(runtime, 'nested/value'), 'only interrupted output');
    const open = filesystem.open,
      unlink = filesystem.unlink;
    const synced = new Set<string>();
    const file = path.join(evidence, 'runtime.partial/nested/value');
    const directory = path.join(evidence, 'runtime.partial/nested');
    const failAt =
      failure === 'file' ? file : failure === 'directory' ? directory : failure === 'rename' ? evidence : null;
    let failed = false,
      deleted = false;
    filesystem.open = async (...args: Parameters<typeof filesystem.open>) => {
      const handle = await open(...args);
      const name = String(args[0]);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (name === failAt) {
          failed = true;
          throw Object.assign(new Error('synthetic flush failure'), { code: 'EIO' });
        }
        await sync();
        synced.add(name);
      };
      return handle;
    };
    filesystem.unlink = async (...args: Parameters<typeof filesystem.unlink>) => {
      deleted = true;
      for (const name of [file, directory, path.join(evidence, 'runtime.partial'), evidence])
        assert(synced.has(name), 'source deletion must follow all replacement flushes: ' + name);
      return unlink(...args);
    };
    syncBuiltinESMExports();
    try {
      if (failure === 'none') {
        await retireRuntime(runtime, evidence);
        assert(deleted);
        assert.equal(await fs.readFile(path.join(evidence, 'runtime/nested/value'), 'utf8'), 'only interrupted output');
      } else {
        await assert.rejects(retireRuntime(runtime, evidence), { code: 'EIO' });
        assert(failed);
        assert.equal(deleted, false);
        assert.equal(await fs.readFile(path.join(runtime, 'nested/value'), 'utf8'), 'only interrupted output');
        const marker = JSON.parse(await fs.readFile(path.join(evidence, 'runtime-retained.json'), 'utf8'));
        assert.equal(marker.complete, false);
        assert.equal(marker.copy, failure === 'rename' ? 'runtime' : 'runtime.partial');
      }
    } finally {
      filesystem.open = open;
      filesystem.unlink = unlink;
      syncBuiltinESMExports();
      await fs.rm(base, { recursive: true, force: true });
    }
  });

async function codexPathFixture(t: import('node:test').TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-codex-paths-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const user = path.join(root, 'home');
  const loc = {
    scratch: path.join(root, 'scratch', 'solve'),
    scratchRoot: path.join(root, 'scratch'),
    executions: path.join(root, 'executions'),
    runtimeRoot: path.join(root, 'runtime'),
  };
  for (const dir of [user, loc.scratch, loc.executions, loc.runtimeRoot]) await fs.mkdir(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: user };
  const controls = { ...codexRuntimeControls, ...codexComputationControls };
  const profile = (environment = env, locations: Parameters<typeof resolveCodexControls>[1] = loc, input = controls) =>
    resolveCodexControls(input, locations, environment)[
      `permissions.${codexSolvePermissionProfile}.filesystem`
    ] as Record<string, string>;
  return { root, user, loc, env, controls, profile };
}

test('both proof sandboxes read only the verified Lean runtime and Mathlib cache', async (t) => {
  const f = await codexPathFixture(t);
  const directory = path.join(f.user, 'toolchain');
  const bin = path.join(directory, 'lean', 'bin');
  const packages = path.join(directory, 'cache', 'packages');
  const runtime = path.join(f.loc.runtimeRoot, 'proof');
  for (const target of [bin, packages, runtime]) await fs.mkdir(target, { recursive: true });
  const verificationToolchain = {
    directory,
    bin,
    packages,
    evidence: {
      lean: '',
      mathlib: '',
      manifestSha256: '',
      toolchainSha256: '',
    },
  };
  const locations = { ...f.loc, runtime, verificationToolchain };
  const leanRuntime = path.dirname(bin);
  const codex = f.profile(f.env, locations);
  assert.equal(codex[leanRuntime], 'read');
  assert.equal(codex[packages], 'read');
  assert.equal(codex[directory], undefined);
  const claude = claudeSandboxSettings(resolveClaudeSandbox(locations, f.env)).filesystem as Record<string, string[]>;
  assert.deepEqual(claude.allowWrite, [locations.scratch, runtime]);
  assert.deepEqual(claude.denyWrite, [
    leanRuntime,
    packages,
    ...(process.platform === 'darwin'
      ? ['/private/tmp/claude', '/private/tmp/claude-' + process.getuid!(), '~/.npm/_logs', '~/.claude/debug']
      : []),
  ]);
  assert.deepEqual(claude.allowRead, [locations.scratch, runtime, leanRuntime, packages]);
  for (const scratch of [locations.scratch, locations.scratch + ':local'])
    assert.deepEqual(codexCommandVariables({ ...locations, scratch }), { NODE_DISABLE_COMPILE_CACHE: '1' });
  const unavailable = path.join(f.user, 'unavailable-config');
  await fs.symlink(path.join(f.root, 'missing-config'), unavailable);
  assert.throws(
    () => resolveClaudeSandbox(locations, { ...f.env, CODEX_HOME: unavailable }),
    /local proof sandbox path could not be resolved/
  );
  const unsafe = { ...f.env, CLAUDE_CONFIG_DIR: directory };
  for (const resolve of [() => f.profile(unsafe, locations), () => resolveClaudeSandbox(locations, unsafe)])
    assert.throws(resolve, /Lean directories overlap a denied store/);
});

test('both native adapters deny the relocated macOS Keychains directory', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const f = await codexPathFixture(t);
  const library = path.join(f.user, 'Library');
  const fixtureStore = path.join(f.root, 'fixture-store');
  await fs.mkdir(library);
  await fs.mkdir(fixtureStore);
  await fs.symlink(fixtureStore, path.join(library, 'Keychains'));
  const profile = f.profile(f.env);
  const claude = resolveClaudeSandbox({ ...f.loc, runtime: path.join(f.loc.runtimeRoot, 'own') }, f.env);
  assert.equal(claude[await fs.realpath(fixtureStore)], 'deny');
  assert.equal(profile[await fs.realpath(path.join(library, 'Keychains'))], 'deny');
  await fs.unlink(path.join(library, 'Keychains'));
  await fs.mkdir(path.join(library, 'Keychains'));
  assert.equal(f.profile(f.env)[await fs.realpath(path.join(library, 'Keychains'))], 'deny');
});

test('Codex masks canonical directory and file credentials without changing acknowledged tokens', async (t) => {
  const f = await codexPathFixture(t);
  const windows = path.join(f.root, 'mnt', 'c', 'Users', 'operator');
  const aws = path.join(windows, '.aws');
  await fs.mkdir(aws, { recursive: true });
  const netrc = path.join(windows, 'netrc');
  await fs.writeFile(netrc, 'synthetic credentials');
  await fs.symlink(aws, path.join(f.user, '.aws'));
  await fs.symlink(netrc, path.join(f.user, '.netrc'));
  const before = canonicalTransportJson(f.controls);
  const profile = f.profile();
  assert.equal(profile[aws], 'deny');
  assert.equal(profile[netrc], 'deny');
  assert.equal(profile[path.join(f.user, '.aws')], undefined, 'never mount tmpfs over the symlink');
  assert.equal(profile[path.join(f.user, '.netrc')], undefined);
  assert.equal(profile['/'], 'read');
  assert.deepEqual(
    Object.entries(profile).filter(([, access]) => access === 'write'),
    [[f.loc.scratch, 'write']]
  );
  assert.equal(canonicalTransportJson(f.controls), before);
  assert(hasCodexComputationControls(f.controls, 'gpt-6-astra'));
  assert.equal(
    resolveCodexControls(f.controls, f.loc, f.env)[`permissions.${codexSolvePermissionProfile}.network.enabled`],
    false
  );
});

test('Codex resolves symlinked parents and missing leaves, and deduplicates equivalent denials', async (t) => {
  const f = await codexPathFixture(t);
  const config = path.join(f.root, 'config-target');
  await fs.mkdir(config);
  await fs.mkdir(path.join(config, 'gh'));
  await fs.symlink(config, path.join(f.user, '.config'));
  const profile = f.profile({ ...f.env, GH_CONFIG_DIR: path.join(config, 'gh') });
  assert.equal(profile[path.join(config, 'gh')], 'deny');
  assert.equal(profile[path.join(config, 'gcloud')], 'deny', 'missing leaf follows its existing linked parent');
  assert.equal(profile[path.join(config, 'coldharvest')], 'deny');
  assert.equal(profile[path.join(f.user, '.config', 'gh')], undefined);
  assert.equal(profile[path.join(f.user, '.aws')], 'deny', 'ordinary missing stores keep their denial');
});

test('Codex resolves nested links before pruning denials so escaped targets remain masked', async (t) => {
  const f = await codexPathFixture(t);
  const ssh = path.join(f.user, '.ssh');
  const escaped = path.join(f.root, 'escaped');
  await fs.mkdir(ssh);
  await fs.mkdir(escaped);
  await fs.symlink(escaped, path.join(ssh, 'codex'));
  const profile = f.profile({ ...f.env, CODEX_HOME: path.join(ssh, 'codex') });
  assert.equal(profile[ssh], 'deny');
  assert.equal(profile[escaped], 'deny');
  assert.equal(profile[path.join(ssh, 'codex')], undefined);
  await fs.mkdir(path.join(ssh, 'nested'));
  await fs.symlink(path.join(ssh, 'nested'), path.join(f.user, '.aws'));
  const nested = f.profile();
  assert.equal(nested[ssh], 'deny');
  assert.equal(nested[path.join(ssh, 'nested')], undefined, 'existing canonical denied parent covers nested target');
});

test('Codex refuses canonical deny collisions with scratch, its descendants, its re-allowed parent or root', async (t) => {
  const f = await codexPathFixture(t);
  const alias = path.join(f.user, '.aws');
  await fs.mkdir(path.join(f.loc.scratch, 'inside'));
  for (const target of [f.loc.scratch, path.join(f.loc.scratch, 'inside'), f.loc.scratchRoot, '/']) {
    await fs.symlink(target, alias);
    assert.throws(() => f.profile(), capability('unambiguous sandbox filesystem layout'), target);
    await fs.unlink(alias);
  }
  const indirect = path.join(f.root, 'scratch-alias');
  await fs.symlink(f.loc.scratch, indirect);
  await fs.symlink(indirect, alias);
  assert.throws(() => f.profile(), capability('unambiguous sandbox filesystem layout'));
});

test('Codex detects a denied credential reached through a writable scratch alias', async (t) => {
  const f = await codexPathFixture(t);
  const target = path.join(f.user, '.aws');
  await fs.mkdir(target);
  const alias = path.join(f.root, 'write-alias');
  await fs.symlink(target, alias);
  assert.throws(
    () => f.profile(f.env, { ...f.loc, scratch: alias }),
    capability('unambiguous sandbox filesystem layout')
  );
});

test('Codex refuses dangling, looping and non-directory credential paths rather than dropping denial', async (t) => {
  const f = await codexPathFixture(t);
  const alias = path.join(f.user, '.aws');
  await fs.symlink(path.join(f.root, 'missing'), alias);
  assert.throws(() => f.profile(), capability('sandbox path resolution'));
  await fs.unlink(alias);
  await fs.symlink(alias, alias);
  assert.throws(() => f.profile(), capability('sandbox path resolution'));
  await fs.unlink(alias);
  const notDirectory = path.join(f.root, 'file');
  await fs.writeFile(notDirectory, 'synthetic');
  assert.throws(
    () => f.profile({ ...f.env, CODEX_HOME: path.join(notDirectory, 'child') }),
    capability('sandbox path resolution')
  );
  await fs.symlink(path.join(f.root, 'missing-config'), path.join(f.user, '.config'));
  assert.throws(() => f.profile(), capability('sandbox path resolution'), 'dangling parent is not an absent leaf');
});

test('Codex refuses glob-bearing canonical targets and ambiguous parent traversal', async (t) => {
  const f = await codexPathFixture(t);
  const target = path.join(f.root, 'credentials[other]');
  await fs.mkdir(target);
  await fs.symlink(target, path.join(f.user, '.aws'));
  assert.throws(() => f.profile(), capability('sandbox path without glob characters'));
  await fs.unlink(path.join(f.user, '.aws'));
  const alias = path.join(f.user, 'parent-alias');
  await fs.symlink(f.loc.scratchRoot, alias);
  assert.throws(
    () => f.profile({ ...f.env, CODEX_HOME: `${alias}/../credentials` }),
    capability('unambiguous sandbox filesystem layout')
  );
});

test('macOS accepts canonical scratch below a symlinked home and still rejects a credential alias to its parent', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const f = await codexPathFixture(t);
  const home = path.join(f.root, 'alias-home');
  await fs.symlink(f.user, home);
  const state = path.join(await fs.realpath(f.user), 'state');
  const scratchRoot = path.join(state, 'scratch');
  const scratch = path.join(scratchRoot, 'solve');
  await fs.mkdir(scratch, { recursive: true });
  const env = { ...f.env, HOME: home, XDG_STATE_HOME: state };
  const loc = { ...f.loc, scratchRoot, scratch, runtime: path.join(f.loc.runtimeRoot, 'own') };
  const profiles = [() => resolveClaudeSandbox(loc, env), () => f.profile(env, loc)];
  for (const profile of profiles) assert.equal(profile()[scratch], 'write');
  await fs.symlink(scratchRoot, path.join(home, '.ssh'));
  for (const profile of profiles) assert.throws(profile, /unambiguous sandbox filesystem layout/);
});

test('native profiles resolve credential aliases according to their confinement engine', async (t) => {
  const f = await codexPathFixture(t);
  const external = path.join(f.root, 'external-native-home');
  await fs.mkdir(external);
  const alias = path.join(f.user, '.codex');
  await fs.symlink(external, alias);
  const claude = resolveClaudeSandbox({ ...f.loc, runtime: path.join(f.loc.runtimeRoot, 'own') }, f.env);
  assert.equal(claude[f.user], 'deny');
  assert.equal(claude[external], process.platform === 'darwin' ? 'deny' : undefined);
  assert.deepEqual(resolveCodexControls(codexRuntimeControls, null, f.env), codexRuntimeControls);
  assert.equal(f.profile()[external], 'deny');
});

test('Codex rejects read/deny aliases instead of selecting whichever entry was last', async (t) => {
  const f = await codexPathFixture(t);
  const target = path.join(f.root, 'credentials');
  await fs.mkdir(target);
  const alias = path.join(f.user, '.aws');
  await fs.symlink(target, alias);
  const tokens = { ...codexSandboxFilesystem, '<gh-config>': 'read' };
  assert.throws(
    () => resolveSandboxFilesystem(tokens, f.loc, { ...f.env, GH_CONFIG_DIR: target }, true),
    capability('unambiguous sandbox filesystem layout')
  );
  assert.throws(
    () =>
      resolveSandboxFilesystem(
        { '<gh-config>': 'read', ...codexSandboxFilesystem, '<codex-home>': 'read' },
        f.loc,
        { ...f.env, CODEX_HOME: target },
        true
      ),
    capability('unambiguous sandbox filesystem layout')
  );
});

test('Codex follows kernel semantics for parent traversal inside credential symlink targets', async (t) => {
  const f = await codexPathFixture(t);
  const v = path.join(f.root, 'v');
  await fs.mkdir(path.join(v, 'real', 'child'), { recursive: true });
  await fs.mkdir(path.join(v, 'real', 'credentials'));
  await fs.mkdir(path.join(v, 'credentials'));
  await fs.symlink(path.join(v, 'real', 'child'), path.join(v, 'link'));
  await fs.symlink(`${v}/link/../credentials`, path.join(f.user, '.aws'));
  await fs.writeFile(path.join(v, 'real', 'credentials', 'marker'), 'actual credential');
  assert.equal(await fs.readFile(path.join(f.user, '.aws', 'marker'), 'utf8'), 'actual credential');
  const profile = f.profile();
  assert.equal(profile[path.join(v, 'real', 'credentials')], 'deny');
  assert.equal(profile[path.join(v, 'credentials')], undefined, 'do not mask the lexical distractor');
});

test('Codex keeps one scratch write when HOME and its state directory are symlinked', async (t) => {
  const f = await codexPathFixture(t);
  const alias = path.join(f.root, 'home-alias');
  await fs.symlink(f.user, alias);
  const state = path.join(alias, '.local', 'state');
  const scratchRoot = path.join(state, 'coldharvest', 'invocation', 'scratch');
  const locations = { ...f.loc, scratchRoot, scratch: path.join(scratchRoot, 'solve') };
  await fs.mkdir(locations.scratch, { recursive: true });
  const profile = f.profile({ HOME: alias, XDG_STATE_HOME: state }, locations);
  assert.equal(profile[path.join(f.user, '.local', 'state', 'coldharvest')], 'deny');
  assert.deepEqual(
    Object.entries(profile).filter(([, access]) => access === 'write'),
    [[process.platform === 'darwin' ? await fs.realpath(locations.scratch) : locations.scratch, 'write']]
  );
  // The source-only native check verifies this alias-spelled scratch rebind against real Codex.
});

test('a go-v1.6 launch adds only its own budget status path to the exact command variables', () => {
  const status = '/tmp/coldharvest-1000-status/0123456789abcdef0123456789abcdef/status.json';
  const expected = { NODE_DISABLE_COMPILE_CACHE: '1', COLDHARVEST_BUDGET_STATUS: status };
  assert.deepEqual(codexCommandVariables({ ...locations, status }), expected);
  assert.deepEqual(codexCommandVariables(locations), { NODE_DISABLE_COMPILE_CACHE: '1' });
  const launched = resolveCodexControls(
    { ...codexRuntimeControls, ...codexComputationControls },
    { ...locations, status },
    {
      HOME: '/home/u',
    }
  );
  assert.deepEqual(launched['shell_environment_policy.set'], expected);
  assert(codexConfigArgs(launched, true).includes(`shell_environment_policy.set=${tomlValue(expected)}`));
  const policy = (extra: Record<string, unknown>) => ({
    shell_environment_policy: {
      inherit: 'core',
      set: expected,
      filters: null,
      experimental_use_profile: null,
      ...extra,
    },
  });
  checkShellEnvironment(policy({}), expected);
  checkShellEnvironment(policy({ include_only: ['PATH', 'NODE_*', 'COLDHARVEST_*'] }), expected);
  const refused = capability('config control shell_environment_policy (inherited command variables)');
  for (const extra of [
    { set: { ...expected, COLDHARVEST_BUDGET_STATUS: '/tmp/other' } },
    { set: { NODE_DISABLE_COMPILE_CACHE: '1' } },
    { set: { ...expected, EXTRA: 'x' } },
    { include_only: ['PATH', 'NODE_DISABLE_COMPILE_CACHE'] },
  ])
    assert.throws(() => checkShellEnvironment(policy(extra), expected), refused, JSON.stringify(extra));
});

test('paid native CLIs use isolated config while both command sandboxes still deny the original homes', async (t) => {
  const { nativeKeyEnvironment, nativeCliEnvironment } = await import('../src/providers/process.ts');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-paid-home-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const original = { HOME: '/home/u', CODEX_HOME: '/opt/codex-home', CLAUDE_CONFIG_DIR: '/opt/claude' };
  for (const provider of ['openai', 'anthropic']) {
    const env = await nativeKeyEnvironment(
      original,
      { mode: 'api_key', provider },
      'test-marker',
      directory,
      'preparation'
    );
    const cli = nativeCliEnvironment(env, directory);
    assert.equal(
      cli[provider === 'openai' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'],
      path.join(directory, '.native-config')
    );
    const policy =
      provider === 'openai'
        ? resolveSandboxFilesystem(codexSandboxFilesystem, locations, env)
        : resolveClaudeSandbox({ ...locations, runtime: '/var/tmp/ch-private-runtime' }, env);
    assert.equal(policy[original.CODEX_HOME], 'deny');
    assert.equal(policy[original.CLAUDE_CONFIG_DIR], 'deny');
    assert.equal(policy[locations.executions], 'deny');
  }
});

test('#192: a Codex home that cannot be written is named before Codex starts; a writable CODEX_HOME is accepted', {
  skip: process.getuid?.() === 0 && 'root writes through directory permissions',
}, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-codex-home-'));
  t.after(async () => {
    await fs.chmod(path.join(root, 'home'), 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'home'),
    writable = path.join(root, 'writable');
  await fs.mkdir(path.join(home, '.codex'), { recursive: true });
  await fs.mkdir(writable);
  const refused = (error: unknown) =>
    error instanceof ProviderError && error.kind === 'unsupported_capability' && error.detail === codexHomeCapability;
  // An agent relays it plainly: Codex cannot be used here, and what would make it usable.
  assert.match(codexHomeCapability, /Codex is not usable by ColdHarvest in this environment: set CODEX_HOME/);
  // A read-only ~/.codex is refused with what to set, and so is a missing one under a read-only home.
  await fs.chmod(path.join(home, '.codex'), 0o500);
  await assert.rejects(checkCodexHome({ HOME: home }), refused);
  await fs.chmod(path.join(home, '.codex'), 0o700);
  await fs.rm(path.join(home, '.codex'), { recursive: true });
  await fs.chmod(home, 0o500);
  await assert.rejects(checkCodexHome({ HOME: home }), refused);
  // A writable CODEX_HOME elsewhere is accepted, existing or still to be created.
  await checkCodexHome({ HOME: home, CODEX_HOME: writable });
  await checkCodexHome({ HOME: home, CODEX_HOME: path.join(writable, 'codex') });
  await fs.chmod(home, 0o700);
  await checkCodexHome({ HOME: home });
});

test('#192: only bubblewrap naming a host refusal counts as a sandbox that cannot start', () => {
  for (const refused of [
    // Unprivileged user namespaces off (a kernel setting), in the wording of older and newer bubblewrap.
    'bwrap: No permissions to creating new namespace, likely because the kernel does not allow non-privileged user namespaces.',
    'bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.',
    'bwrap: Creating new namespace failed: Operation not permitted',
    // Ubuntu 24.04's AppArmor restriction.
    'bwrap: setting up uid map: Permission denied',
    // A container that refuses the network namespace or the /proc mount.
    'bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted',
    'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted',
    "bwrap: Can't mount proc on /newroot/proc: Operation not permitted",
    // Wherever Codex prints it.
    '2026-12-16T21:00:00Z ERROR codex: sandbox: bwrap: setting up uid map: Permission denied\n',
  ])
    assert.equal(sandboxRefused(refused), true, refused);
  for (const other of [
    '',
    'Error: failed to load configuration: Permission denied (os error 13)',
    'bwrap: execvp /usr/bin/node: No such file or directory',
    'bwrap: Unknown option --foo',
    "bwrap: Can't find source path /missing: No such file or directory",
    'sandbox required but unavailable',
    'error: No permissions to create a new namespace',
    // The same operations failing for a reason that is not the host refusing them: these fail closed.
    'bwrap: Creating new namespace failed: Cannot allocate memory',
    "bwrap: Can't mount proc on /newroot/proc: No such file or directory",
    'bwrap: setting up uid map: Invalid argument',
    'bwrap: loopback: Failed RTM_NEWADDR: No buffer space available',
  ])
    assert.equal(sandboxRefused(other), false, other);
});

test('#179 W8n: the runtime instructions name the nested ColdHarvest tools; the earlier text is recognized only as it was', () => {
  assert.match(codexRuntimeInstructions, /the only nested tools are this task’s ColdHarvest tools/);
  assert.match(codexRuntimeInstructions, /description in ALL_TOOLS for its full argument shape/);
  assert.doesNotMatch(codexRuntimeInstructions, /surface is empty/);
  assert.match(codexRuntimeInstructionsBefore, /The nested code-mode tool surface is empty\./);
  const before = { ...codexRuntimeControls, developer_instructions: codexRuntimeInstructionsBefore };
  assert(hasCodexRuntimeControls(codexRuntimeControls, 'gpt-6-luna'));
  assert(hasCodexRuntimeControls(before, 'gpt-6-luna'));
  assert.equal(codexRuntimeControlsFor('gpt-6-luna').developer_instructions, codexRuntimeInstructions);
  assert.equal(codexRuntimeControlsFor('gpt-6-luna', before).developer_instructions, codexRuntimeInstructionsBefore);
  assert.equal(codexRuntimeControlsFor('gpt-6-luna', codexRuntimeControls), codexRuntimeControls);
  // Any other text is no runtime surface, and a built-in-web model has only its own.
  assert(!hasCodexRuntimeControls({ ...codexRuntimeControls, developer_instructions: 'other' }, 'gpt-6-luna'));
  assert(!hasCodexRuntimeControls(before, 'gpt-6.3-astra'));
  assert.equal(codexRuntimeControlsFor('gpt-6.3-astra', before), codexBuiltInWebControls);
  // Only the instructions may be the earlier ones: every other control is still exact.
  assert(!hasCodexRuntimeControls({ ...before, 'features.standalone_web_search': false }, 'gpt-6-luna'));
});
