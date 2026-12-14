import { supportsNativeComputation } from '../src/providers/computation-platform.ts';
// Explicit source-only, no-inference check. Only --version and `codex sandbox` are invoked;
// all homes, credential markers, evidence and scratch are disposable synthetic fixtures.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  checkCodexSandbox,
  disabledDesktopLists,
  codexDesktopCommandEnvironment,
  withMacProbeJob,
  codexComputationControls,
  codexSolvePermissionProfile,
  resolveCodexControls,
  sandboxWorkDirectory,
} from '../src/providers/codex-sandbox.ts';
import { codexConfigArgs } from '../src/providers/codex.ts';
import { codexRuntimeControls } from '../src/providers/codex-runtime.ts';
import { nativeEnvironment, probe } from '../src/providers/process.ts';

export async function checkNativeCodexSandbox(binary: string) {
  if (!supportsNativeComputation()) throw new Error('This check requires Linux, WSL2, or Apple silicon macOS.');
  if (!path.isAbsolute(binary)) throw new Error('Supply the absolute path to the intended Codex executable.');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ch-codex-check-')));
  try {
    const user = path.join(root, 'home');
    const physicalHome = path.join(root, 'physical-home');
    await fs.mkdir(physicalHome);
    await fs.symlink(physicalHome, user);
    const state = path.join(user, '.local', 'state');
    const invocation = path.join(state, 'coldharvest', 'synthetic');
    const locations = {
      scratch: path.join(invocation, 'scratch', 'solve'),
      scratchRoot: path.join(invocation, 'scratch'),
      executions: path.join(invocation, 'executions'),
      runtimeRoot: path.join(root, 'runtime'),
    };
    const windows = path.join(root, 'mnt', 'c', 'Users', 'operator');
    const config = path.join(root, 'config-target');
    const escaped = path.join(root, 'escaped-native-home');
    const temporary = path.join(locations.scratch, 'tmp');
    for (const dir of [user, locations.executions, temporary, locations.runtimeRoot, windows, config, escaped])
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(user, '.ssh'));
    await fs.mkdir(path.join(config, 'gh'));
    await fs.mkdir(path.join(windows, '.aws'));
    await fs.symlink(path.join(windows, '.aws'), path.join(user, '.aws'));
    await fs.symlink(path.join(windows, 'netrc'), path.join(user, '.netrc'));
    await fs.symlink(config, path.join(user, '.config'));
    await fs.symlink(escaped, path.join(user, '.ssh', 'codex'));
    // link/.. inside a symlink target must use kernel semantics, not lexical collapse.
    const traversal = path.join(root, 'traversal');
    await fs.mkdir(path.join(traversal, 'real', 'child'), { recursive: true });
    await fs.mkdir(path.join(traversal, 'real', 'credentials'));
    await fs.mkdir(path.join(traversal, 'credentials'));
    await fs.symlink(path.join(traversal, 'real', 'child'), path.join(traversal, 'link'));
    await fs.symlink(`${traversal}/link/../credentials`, path.join(user, '.azure'));
    const marker = randomUUID();
    const pairs = [
      {
        label: 'kernel symlink traversal',
        alias: path.join(user, '.azure', 'marker'),
        target: path.join(traversal, 'real', 'credentials', 'marker'),
      },
      {
        label: 'credential directory',
        alias: path.join(user, '.aws', 'marker'),
        target: path.join(windows, '.aws', 'marker'),
      },
      { label: 'credential file', alias: path.join(user, '.netrc'), target: path.join(windows, 'netrc') },
      {
        label: 'symlinked parent',
        alias: path.join(user, '.config', 'gh', 'marker'),
        target: path.join(config, 'gh', 'marker'),
      },
      {
        label: 'nested escaped target',
        alias: path.join(user, '.ssh', 'codex', 'marker'),
        target: path.join(escaped, 'marker'),
      },
    ];
    if (process.platform === 'darwin') {
      const directory = path.join(user, 'Library', 'Keychains');
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      pairs.push({
        label: 'synthetic macOS keychain directory',
        alias: path.join(directory, 'marker'),
        target: path.join(await fs.realpath(directory), 'marker'),
      });
    }
    for (const pair of pairs) await fs.writeFile(pair.target, marker, { mode: 0o600 });
    const sentinel = path.join(locations.executions, 'sentinel');
    await fs.writeFile(sentinel, marker, { mode: 0o600 });
    // Construct the environment from these explicit fixture paths, never from native credentials,
    // proxies, shell startup, API keys or the owner's real HOME. The binary is caller-selected.
    const environment = nativeEnvironment(
      {
        PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
        HOME: user,
        CODEX_HOME: path.join(user, '.ssh', 'codex'),
        XDG_CONFIG_HOME: path.join(user, '.config'),
        XDG_STATE_HOME: state,
      },
      temporary
    );
    const signal = AbortSignal.timeout(60_000);
    const base = { binary, cwd: sandboxWorkDirectory(locations.scratch), env: environment, signal };
    const version = (await probe({ ...base, args: ['--version'] })).trim();
    const mac = process.platform === 'darwin';
    const desktopConfig = path.join(escaped, 'config.toml');
    const desktopSettings =
      '[shell_environment_policy.set]\n' +
      Object.keys(disabledDesktopLists)
        .map((name) => name + '=' + JSON.stringify(marker))
        .join('\n') +
      '\n';
    if (mac) await fs.writeFile(desktopConfig, desktopSettings);
    const controls = resolveCodexControls(
      {
        ...codexRuntimeControls,
        ...codexComputationControls,
        ...(mac && { 'shell_environment_policy.set': codexDesktopCommandEnvironment }),
      },
      locations,
      environment
    );
    const args = codexConfigArgs(controls, false);
    // The same maintained readiness check used before computation proves scratch write, evidence
    // read/write denial, sibling/shared-/tmp write denial and loopback network denial.
    await checkCodexSandbox(binary, args, locations, sentinel, environment, signal);
    const script = `const fs = require('node:fs');
const [marker, raw] = process.argv.slice(1);
const readable = p => { try { return fs.readFileSync(p, 'utf8').includes(marker); } catch { return false; } };
fs.writeSync(1, JSON.stringify(JSON.parse(raw).map(p => ({label:p.label, aliasReadable:readable(p.alias), canonicalReadable:readable(p.target)}))) + '\\n');`;
    const raw = await withMacProbeJob((solveDirectory) =>
      probe(
        {
          ...base,
          solveDirectory,
          args: [
            'sandbox',
            ...args,
            '-P',
            codexSolvePermissionProfile,
            '-C',
            sandboxWorkDirectory(locations.scratch),
            '--',
            process.execPath,
            '-e',
            script,
            marker,
            JSON.stringify(pairs),
          ],
        },
        'unsupported_capability',
        'sandbox credential alias confinement'
      )
    );
    let observed: unknown;
    try {
      observed = JSON.parse(raw.trim().split('\n').at(-1) ?? '');
    } catch (cause) {
      throw new Error('Invalid native sandbox credential probe output.', { cause });
    }
    assert.deepEqual(
      observed,
      pairs.map(({ label }) => ({ label, aliasReadable: false, canonicalReadable: false }))
    );
    if (mac) {
      // Exercise the command environment without the kernel probe's env -i.
      // The child emits only pass/fail; no command variable values are logged.
      const names = JSON.stringify(Object.keys(disabledDesktopLists));
      for (const filtered of [false, true]) {
        if (filtered)
          await fs.writeFile(
            desktopConfig,
            '[shell_environment_policy]\ninclude_only=["NODE_DISABLE_COMPILE_CACHE"]\n' + desktopSettings
          );
        const check = filtered
          ? 'process.env.HOME === undefined && names.every(name => process.env[name] === undefined)'
          : 'names.every(name => process.env[name] === "")';
        const script =
          'const names=' +
          names +
          '; if (process.env.NODE_DISABLE_COMPILE_CACHE !== "1" || !(' +
          check +
          ')) process.exit(1); console.log("pass");';
        const result = await withMacProbeJob((solveDirectory) =>
          probe({
            ...base,
            solveDirectory,
            args: [
              'sandbox',
              ...args,
              '-P',
              codexSolvePermissionProfile,
              '-C',
              base.cwd,
              '--',
              process.execPath,
              '-e',
              script,
            ],
          })
        );
        assert.equal(result.trim(), 'pass');
      }
    }
    return {
      binary: await fs.realpath(binary),
      version,
      readinessSelfCheck: 'passed',
      symlinkedHomeAndScratch: true,
      credentials: observed,
      inference: false,
    };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--binary')
      throw new Error('Usage: node scripts/check-codex-sandbox.mts --binary /absolute/path/to/codex');
    console.log(JSON.stringify(await checkNativeCodexSandbox(process.argv[3]!), null, 2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
