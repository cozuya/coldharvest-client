// The installed entry point end to end: argv is parsed by `src/args.ts`, dispatched by `src/app.ts` to the
// go-v2 controller, and run against the pinned go-v2.1 server with the synthetic native executables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { run, type RunOptions } from '../../src/app.ts';
import type { CliContext } from '../../src/context.ts';
import { EXIT } from '../../src/exit-codes.ts';
import { LaunchAccounts } from '../../src/launch/accounts.ts';
import { LaunchJournal, launchJournalRoot } from '../../src/launch/journal.ts';
import { LaunchService, LaunchServiceError } from '../../src/launch/service.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';
import type { SetupPrompts } from '../../src/workflow/setup.ts';
import { withLaunchCoupled, type LaunchFixture } from '../helpers/launch-coupled.mts';
import { providerNatives } from '../helpers/launch-native.mts';

const setupAnswers: SetupPrompts = {
  notice: async () => {},
  consent: async () => true,
  mode: async () => 'subscription',
  defaultProvider: async () => 'openai',
  key: async () => null,
  acknowledgeByok: async () => true,
  solverSeed: async () => false,
};
async function installed(f: LaunchFixture) {
  const native = await providerNatives(f.scratch);
  const env = {
    PATH: process.env.PATH,
    HOME: f.scratch,
    XDG_STATE_HOME: path.join(f.scratch, 'state'),
    XDG_CONFIG_HOME: path.join(f.scratch, 'config'),
    NO_COLOR: '1',
  };
  let stdout = '',
    stderr = '';
  const context: CliContext = {
    invocationCwd: f.scratch,
    commandName: 'ch',
    version: '0.0.0-coupled-fixture',
    profile: LOCAL_DEVELOPMENT,
    env,
    stdout: { write: (text: string) => void (stdout += text) },
    stderr: { write: (text: string) => void (stderr += text) },
  };
  const accounts = new LaunchAccounts(path.join(f.scratch, 'config', 'launch-accounts.json'));
  const options: RunOptions = {
    platform: 'linux',
    httpClient: f.http,
    accounts,
    signal: f.signal,
    executor: (task, root) => native.executor(task, root),
    native: (root) => native.native(root),
    setupPrompts: setupAnswers,
  };
  return {
    native,
    accounts,
    journal: async () => new LaunchJournal(launchJournalRoot(env)).load((await accounts.active())!.accountId),
    ch: async (...argv: string[]) => {
      stdout = stderr = '';
      const code = await run(argv, context, options);
      return { code, stdout, stderr };
    },
  };
}

// #92 B2: an attempt with a result ends on a card titled by its outcome; one without, by how it ended.
const ended =
  /(?:Attempt complete\.|(?:Solved|Refuted) as stated · |Partial progress — |Claimed (?:solved|refuted) as stated, not confirmed — |\b(?:Not solved|Inconclusive)\n)/;
test('the installed commands run on go-v2: login, setup, go, run --fresh, resume, and sync', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const c = await installed(f);
    // Before login nothing is sent anywhere.
    const early = await c.ch('run', '7');
    assert.deepEqual([early.code, /Run ch login to begin\./.test(early.stdout)], [EXIT.setup, true], early.stdout);
    // login leads into setup when a terminal can answer it.
    const login = await c.ch('login');
    assert.equal(login.code, EXIT.ok, login.stdout);
    assert.match(login.stdout, /Setup saved\./);
    assert.match((await c.ch('login')).stdout, /Stored setup is ready\. Run ch go/);
    const go = await c.ch('go');
    assert.equal(go.code, EXIT.ok, go.stdout);
    assert.match(go.stdout, ended);
    const target = (await c.journal()).invocations.at(-1)!.workflow!.selection!.targetId;
    // `run` takes the catalog number or the ID, and `--fresh` reaches the service.
    const number = /\nCH-(\d+) · /.exec(go.stdout)![1]!;
    const rerun = await c.ch('run', `CH-${number}`, '--fresh');
    assert.equal(rerun.code, EXIT.ok, rerun.stdout);
    assert.match(rerun.stdout, ended);
    const sent = (await c.journal()).invocations.at(-1)!;
    assert.deepEqual(
      [
        sent.command,
        (sent.startRequest as { target: unknown; fresh: boolean }).target,
        (sent.startRequest as { fresh: boolean }).fresh,
      ],
      ['run', Number(number), true]
    );
    assert.equal(sent.workflow!.selection!.targetId, target);
    const byId = await c.ch('run', target);
    assert.equal(byId.code, EXIT.ok, byId.stdout);
    assert.equal(((await c.journal()).invocations.at(-1)!.startRequest as { fresh: boolean }).fresh, false);
    const resumed = await c.ch('resume');
    assert.deepEqual([resumed.code, ended.test(resumed.stdout)], [EXIT.ok, true]);
    // #67 H03: `sync` rebuilds the latest attempt's results folder.
    const synced = await c.ch('sync');
    assert.equal(synced.code, EXIT.ok, synced.stdout);
    assert.match(synced.stdout, /Results path:/);
    const noMatch = await c.ch('verify', 'CH-999999', '--yes');
    assert.equal(noMatch.code, EXIT.ok, noMatch.stdout);
    assert.match(noMatch.stdout, /Nothing to verify/);
    assert.equal((await c.ch('run', '7', '--bogus')).code, EXIT.usage);
    // go-v2.62: logout ends the session on the server too, so the receipt it discarded is refused from then on.
    const receipt = (await c.accounts.active())!.receipt!;
    const out = await c.ch('logout');
    assert.match(out.stdout, /Local development receipt removed\./);
    assert.match(out.stdout, /The server ended this session\./);
    assert.equal(await c.accounts.active(), null);
    await assert.rejects(
      new LaunchService(LOCAL_DEVELOPMENT, f.http).call('session', {}, undefined, receipt, f.signal),
      (error: unknown) => error instanceof LaunchServiceError && error.code === 'AUTH_REVOKED'
    );
    await fs.access(path.join(f.scratch, 'state'));
  });
});
