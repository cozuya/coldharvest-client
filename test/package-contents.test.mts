import test from 'node:test';
import assert from 'node:assert/strict';
import { isRuntimePath, npmEnvironment, npmInvocation, packageProblems } from '../scripts/package-contents.mts';

test('npm runs without pnpm-injected variables but keeps the user npm configuration', () => {
  const env = npmEnvironment({
    PATH: '/bin',
    NPM_CONFIG_PREFIX: '/home/me/.npm-global',
    npm_config_registry: 'https://registry.example.invalid/',
    NPM_TOKEN: 'secret',
    npm_config_user_agent: 'pnpm/11.25.0',
    npm_config_node_gyp: '/pnpm/node-gyp',
    npm_command: 'run-script',
    npm_execpath: '/pnpm',
    npm_node_execpath: '/pnpm',
    npm_lifecycle_event: 'install:local',
    npm_lifecycle_script: 'node scripts/install-local.mts',
    npm_package_name: 'coldharvest',
    npm_package_json: '/repo/package.json',
    pnpm_config_verify_deps_before_run: 'false',
    PNPM_SCRIPT_SRC_DIR: '/repo',
  });
  assert.deepEqual(env, {
    PATH: '/bin',
    NPM_CONFIG_PREFIX: '/home/me/.npm-global',
    npm_config_registry: 'https://registry.example.invalid/',
    NPM_TOKEN: 'secret',
  });
});

test('Windows npm runs through its JavaScript entry so arguments keep their boundaries', () => {
  const execPath = 'C:\\Program Files\\nodejs\\node.exe';
  const destination = 'C:\\Users\\Jane Doe\\client\\local-pack';
  assert.deepEqual(npmInvocation(['pack', '--pack-destination', destination], { platform: 'win32', execPath }), {
    file: execPath,
    args: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', 'pack', '--pack-destination', destination],
  });
  assert.deepEqual(npmInvocation(['pack'], { platform: 'linux', execPath: '/usr/bin/node' }), {
    file: 'npm',
    args: ['pack'],
  });
});

test('the runtime allowlist admits built JavaScript, the audit source and runtime helpers', () => {
  for (const file of [
    'dist/cli.js',
    'dist/sub/module.js',
    'dist/launch/publish/retain-build.py',
    'dist/launch/publish/mathlib-hashes.py',
    'dist/providers/diagnostic.py',
    'dist/providers/macos-job.py',
    'dist/launch/verification-audit.lean',
    'dist/launch/verification-scratch-check.lean',
    'package.json',
    'LICENSE',
    'NOTICE',
    'scripts/shortcut.mjs',
  ])
    assert(isRuntimePath(file), file);
  for (const file of [
    'src/cli.ts',
    'scripts/format.mts',
    'biome.json',
    '.claude/settings.json',
    'dist/cli.js.map',
    'dist/launch/other-audit.lean',
    'dist/../x.js',
    'node_modules/mongodb/index.js',
    'node_modules/.pnpm/hidden/index.js',
    'node_modules/zod/../../secret.json',
  ])
    assert.equal(isRuntimePath(file), false, file);
  assert.deepEqual(packageProblems(['package.json']), [
    // The license and the NOTICE that licenses the bundled contract artifact (owner, 2026-12-13).
    'missing file: LICENSE',
    'missing file: NOTICE',
    'missing file: dist/cli.js',
    'missing file: dist/profile.js',
    'missing file: dist/launch/submit-server.js',
    'missing file: dist/launch/publish/retain-build.py',
    'missing file: dist/launch/publish/mathlib-hashes.py',
    'missing file: dist/providers/diagnostic.py',
    'missing file: dist/providers/macos-job.py',
    'missing file: dist/launch/verification-audit.lean',
    'missing file: dist/launch/verification-scratch-check.lean',
    'missing file: scripts/postinstall.mjs',
    'missing file: scripts/shortcut.mjs',
    'missing file: vendor/coldharvest-contracts-go-v2.62.tgz',
    'missing file: node_modules/@coldharvest/contracts/package.json',
    'missing file: node_modules/@coldharvest/contracts/dist/go-v1/index.js',
    'missing file: node_modules/@coldharvest/contracts/dist/go-v2/index.js',
    'missing file: node_modules/zod/package.json',
  ]);
});
