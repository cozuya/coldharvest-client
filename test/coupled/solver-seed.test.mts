// Real service settings/CAS and invocation pins, with no provider execution or seed template in the client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withCoupled } from '../helpers/coupled.mts';
import { coupledServer } from '../helpers/coupled-server.mts';
import { Accounts } from '../../src/persistence/accounts.ts';
import { Journal } from '../../src/persistence/journal.ts';
import { login, startGo } from '../../src/workflow/entry.ts';
import { configure, type SetupPrompts } from '../../src/workflow/setup.ts';
import { CONTRIBUTION_VERSION, settingsIntent } from '../../src/workflow/readiness.ts';
import { ResearchSession } from '../../src/workflow/session.ts';
import { pause } from '../helpers/resume-fixture.mts';
import { clientCapabilities } from '../../src/service/profiles.ts';
import { resumeResearch } from '../../src/workflow/resume.ts';
import { ServiceError } from '../../src/service/messages.ts';
import { ResearchUi } from '../../src/ui/research.ts';
import { LocalUi } from '../../src/ui/local.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';

const prompts = (answer: boolean): SetupPrompts => ({
  notice: async () => {},
  consent: async () => true,
  mode: async (provider) => (provider === 'openai' ? 'subscription' : 'disabled'),
  defaultProvider: async () => {
    throw new Error('sole provider');
  },
  key: async () => {
    throw new Error('subscription');
  },
  acknowledgeByok: async () => {
    throw new Error('subscription');
  },
  solverSeed: async () => answer,
});
async function local(f: any) {
  const accounts = new Accounts(path.join(f.scratch, 'config/accounts.json'));
  const journal = new Journal(path.join(f.scratch, 'journal'));
  const account = await login(accounts, f.service, 'synthetic-seed', f.signal);
  return { accounts, journal, account };
}
async function displayResume(f: any, accounts: Accounts, journal: Journal) {
  let output = '';
  const stream = {
    write: (text: string) => {
      output += text;
    },
  };
  const ui = new LocalUi({
    invocationCwd: f.scratch,
    commandName: 'ch',
    version: 'synthetic-seed',
    profile: LOCAL_DEVELOPMENT,
    env: {},
    stdout: stream,
    stderr: stream,
  });
  const view = new ResearchUi(ui);
  const boundary = new Error('synthetic stop after resume plan, before provider work');
  const plan = view.plan.bind(view);
  view.plan = async (value) => {
    await plan(value);
    throw boundary;
  };
  try {
    await assert.rejects(
      resumeResearch(
        journal,
        f.service,
        accounts,
        (await accounts.active())!,
        () => {
          throw new Error('no provider work');
        },
        view,
        f.signal
      ),
      (error) => error === boundary
    );
  } finally {
    await ui.close();
  }
  return output;
}

for (const answer of ['on', 'off', 'unset'] as const)
  test(`real Fastify/Mongo: solver seed ${answer} syncs and remains pinned across setup and policy changes`, {
    timeout: 120000,
  }, async (t) => {
    await withCoupled(t, async (f) => {
      const { publishSyntheticNextPolicy } = await coupledServer();
      await publishSyntheticNextPolicy(f.store, undefined, undefined, 'v9');
      const { accounts, journal, account } = await local(f);
      assert.equal(account.settings.preferences.solverSeed, 'unset');
      if (answer === 'unset') {
        // Existing consent/provider settings, from before the new question. No prompt is invoked by startGo.
        await accounts.setup(
          account,
          { modes: { openai: 'subscription', anthropic: 'disabled' }, defaultProvider: 'openai' },
          account.keys,
          { contribution: CONTRIBUTION_VERSION, byok: null }
        );
      } else await configure(accounts, account, prompts(answer === 'on'));
      const pending = (await accounts.active())!;
      assert.equal(pending.settings.preferences.solverSeed, 'unset');
      const intent = settingsIntent(pending);
      assert.equal(intent.change?.solverSeed, answer === 'unset' ? undefined : answer);
      const entry = await startGo(accounts, journal, f.service, pending, 'synthetic-seed', f.scratch, null, f.signal);
      const pin = structuredClone(entry.workflow!.plan.solveInput!);
      assert.equal(pin.seed.preference, answer);
      assert.equal(pin.seed.policy === null, answer !== 'on');
      assert.deepEqual(entry.startRequest!.settings, intent);
      assert.equal((await accounts.active())!.intent, null);
      assert.equal((await accounts.active())!.settings.preferences.solverSeed, answer);
      const freshLogin = await login(accounts, f.service, 'synthetic-seed', f.signal);
      assert.equal(freshLogin.settings.preferences.solverSeed, answer, 'server persisted the answer');
      await pause(
        f,
        new ResearchSession(journal, f.service, account.accountId, account.receipt!, entry.invocationId, entry.workerId)
      );
      await configure(accounts, (await accounts.active())!, prompts(answer !== 'on'));
      const changed = settingsIntent((await accounts.active())!);
      await publishSyntheticNextPolicy(f.store, 'synthetic-next-replacement', undefined, 'v9');
      const output = await displayResume(f, accounts, new Journal(journal.root));
      assert(
        output.includes(`Solver seed: ${answer === 'on' ? 'on' : answer === 'off' ? 'off' : 'off (never answered)'}.`),
        output
      );
      assert.deepEqual(settingsIntent((await accounts.active())!), changed, 'resume keeps the newer local intent');
      const current = (await journal.latest(account.accountId))!.workflow!;
      const resumed = await f.service.call(
        'resume',
        { workflowId: current.id },
        {
          protocol: 'go-v1',
          idempotencyKey: randomUUID(),
          workflowRevision: current.revision,
          workerId: randomUUID(),
          client: clientCapabilities('synthetic-seed'),
        },
        account.receipt,
        f.signal
      );
      assert.deepEqual(resumed.workflow.plan.solveInput, pin, 'server takeover retains original seed revision/hash');
      assert(!f.exchanges.some((x: any) => /\/(dispatch|inputs)$/.test(x.path)));
      assert(!JSON.stringify(f.exchanges).includes('SYNTHETIC solver seed text.'));
      assert(!JSON.stringify(await accounts.active()).includes('SYNTHETIC solver seed text.'));
    });
  });

test('real Fastify/Mongo: a seed answer rejected under a legacy policy rolls back settings and retains local intent', {
  timeout: 120000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { accounts, journal, account } = await local(f);
    await configure(accounts, account, prompts(true));
    const pending = (await accounts.active())!;
    await assert.rejects(
      startGo(accounts, journal, f.service, pending, 'synthetic-seed', f.scratch, null, f.signal),
      (error) => error instanceof ServiceError && error.code === 'BAD_REQUEST'
    );
    assert.equal((await journal.latest(account.accountId))!.startRejected, true);
    assert.equal((await journal.latest(account.accountId))!.workflow, null);
    assert.deepEqual((await accounts.active())!.intent, pending.intent);
    const refreshed = await login(accounts, f.service, 'synthetic-seed', f.signal);
    assert.deepEqual(refreshed.settings, account.settings, 'failed start did not partly apply the seed or providers');
    assert.deepEqual(refreshed.intent, pending.intent);
    const { publishSyntheticNextPolicy } = await coupledServer();
    await publishSyntheticNextPolicy(f.store, undefined, undefined, 'v9');
    const accepted = await startGo(
      accounts,
      journal,
      f.service,
      refreshed,
      'synthetic-seed',
      f.scratch,
      null,
      f.signal
    );
    assert.equal(accepted.workflow!.plan.solveInput!.seed.preference, 'on');
    assert.equal((await accounts.active())!.intent, null);
  });
});

test('real Fastify/Mongo: lost start replays the original seed answer and preserves a newer setup answer', {
  timeout: 120000,
}, async (t) => {
  await withCoupled(t, async (f) => {
    const { publishSyntheticNextPolicy } = await coupledServer();
    await publishSyntheticNextPolicy(f.store, undefined, undefined, 'v9');
    const { accounts, journal, account } = await local(f);
    await configure(accounts, account, prompts(true));
    f.loseNext((exchange: any) => exchange.path === '/v1/target-requests' && exchange.status === 200);
    await assert.rejects(
      startGo(accounts, journal, f.service, (await accounts.active())!, 'synthetic-seed', f.scratch, null, f.signal)
    );
    const original = (await journal.latest(account.accountId))!.startRequest;
    assert.equal((await journal.latest(account.accountId))!.workflow, null);
    await configure(accounts, (await accounts.active())!, prompts(false));
    const changed = settingsIntent((await accounts.active())!);
    f.advance(120000);
    assert.match(await displayResume(f, accounts, new Journal(journal.root)), /Solver seed: on\./);
    assert.deepEqual(
      f.exchanges.filter((x: any) => x.path === '/v1/target-requests').map((x: any) => x.body),
      [original, original]
    );
    assert.deepEqual(settingsIntent((await accounts.active())!), changed);
    assert.equal((await journal.latest(account.accountId))!.workflow!.plan.solveInput!.seed.preference, 'on');
  });
});
