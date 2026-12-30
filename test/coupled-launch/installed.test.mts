import { DEVELOPMENT_TERMS_VERSION as TERMS_VERSION } from '../../src/profile.ts';
import { EXIT } from '../../src/exit-codes.ts';
import { backTranslationReceipts } from '../../src/launch/verification-backtranslation.ts';
import { PrivateStoreError } from '../../src/persistence/private-store.ts';
// The packaged gate for go-v2: the actual npm-installed CLI, the pinned go-v2.1 Fastify server and isolated
// Mongo. Only the provider boundary is synthetic (the native executables on PATH), and setup is answered in a
// real terminal (a PTY from util-linux `script`). A test-only preload points the client's fixed
// http://127.0.0.1:3030 at the fixture's port and refuses every other connection.
import { readArtifactBytes, readArtifactJson } from '../../src/launch/artifacts.ts';
import { PublicationRouteCheckStore, verificationRoutePass } from '../../src/launch/route-check.ts';
import { fixtureToolchain } from '../helpers/toolchain.mts';
import { syntheticPdf } from '../helpers/synthetic-pdf.mts';
import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  breakRecordWorkType,
  noveltyContextSchema,
  postSolveNoveltyOutputSchema,
  refuteClaimWorkType,
  researchContractRevision,
  screeningLeadLookup,
  solveOutputSchema,
  standingRecordScreenSchema,
  verificationCheckSchema,
  verifyDefaultCapMicrousd,
} from '@coldharvest/contracts/go-v2';
import { outputFixtures } from '@coldharvest/contracts/go-v2/fixtures';
import { ROOT } from '../../scripts/build.mts';
import { packLocal, type PackedClient } from '../../scripts/pack-local.mts';
import { installLayout, verifyInstall } from '../../scripts/install-local.mts';
import { runNpm } from '../../scripts/package-contents.mts';
import { LaunchAccounts, launchAccountFile } from '../../src/launch/accounts.ts';
import { LAUNCH_CONTRIBUTION_VERSION } from '../../src/launch/commands.ts';
import { inheritedResearchHeader } from '../../src/launch/engine.ts';
import { BYOK_VERSION } from '../../src/workflow/readiness.ts';
import { LaunchJournal, launchJournalRoot } from '../../src/launch/journal.ts';
import { verificationToolchainRoot } from '../../src/launch/verification-toolchain.ts';
import { verificationLeanPin } from '../../src/launch/verification-pins.ts';
import { gitEnvironment } from '../../src/launch/publish/github.ts';
import { publicationDocuments } from '../../src/launch/publish/package.ts';
import { matchesVerificationPins } from '../../src/launch/verification-inputs.ts';
import { verificationSha256 } from '../../src/launch/verification-snapshot.ts';
import { resultsFolderName, resultsFolderWorkflow } from '../../src/launch/results.ts';
import { acquirePathLock } from '../../src/persistence/path-lock.ts';
import { runIndexRoot } from '../../src/persistence/run-index-file.ts';
import { NoveltyIndex, noveltyIndexFile } from '../../src/launch/novelty-index.ts';
import { runNoveltyLabel } from '../../src/launch/novelty-others.ts';
import { copiedMark, sandboxExtractor } from '../../src/launch/novelty-pdf.ts';
import { launchMutation } from '../../src/launch/service.ts';
import {
  addDiscipline,
  addInventory,
  inventoryPartId,
  inventoryTitle,
  withLaunchCoupled,
  type LaunchFixture,
} from '../helpers/launch-coupled.mts';
import { seedInventory, seedPartId } from '../helpers/seed-inventory.mts';
import { packagedScenario, rankedScout } from '../helpers/launch-native.mts';
import {
  coveringRecordCandidate,
  coveringRecordCommit,
  coveringRecordLeanPlan,
  coveringRecordWitnessDigest,
  recordCandidate,
  recordLeanPlan,
  recordScreenOutput,
} from '../helpers/standing-record.mts';
import {
  installedPublicationFixtures,
  installedPublicationOutput,
  publicationPhase,
} from '../helpers/installed-publication.mts';

const scratch = await fs.mkdtemp(path.join(process.env.COLDHARVEST_TEST_SCRATCH ?? os.tmpdir(), 'ch-packed-launch-'));
const tools = fixtureToolchain(scratch);
const layout = installLayout(tools.prefix());
let packed: PackedClient;
before(async () => {
  assert.equal(spawnSync('script', ['--version']).status, 0, 'real PTY setup is required, not skipped');
  packed = process.env.COLDHARVEST_TEST_PACK
    ? JSON.parse(await fs.readFile(process.env.COLDHARVEST_TEST_PACK, 'utf8'))
    : tools.withPath(() => packLocal(path.join(scratch, 'pack')));
  runNpm(
    ['install', '--global', '--prefix', layout.prefix, '--no-audit', '--no-fund', '--prefer-offline', packed.tarball],
    { cwd: scratch, env: tools.environment() }
  );
  tools.withPath(() => verifyInstall(layout, packed));
});
after(() => fs.rm(scratch, { recursive: true, force: true }));
// #92 B2: an attempt with a result ends on a card titled by its outcome; one without, by how it ended.
const ended =
  /(?:Attempt complete\.|(?:Solved|Refuted) as stated · |Partial progress — |Claimed (?:solved|refuted) as stated, not confirmed — |\b(?:Not solved|Inconclusive)\n)/;
const met = /Solved as stated · supported by critique \(exact target match\)/;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/**
 * Runs the installed command. With `answers` it runs in a PTY and types each answer when its prompt is
 * shown; every prompt must appear, in order. #134: the synthetic harnesses report Codex 0.164.0 and Claude Code
 * 2.1.284, older than the versions setup offers, so each upgrade offer is answered with its default (No, keep the
 * installed harness) outside that sequence: one answer per offer notice, to the prompt printed after it.
 */
async function installed(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  {
    answers = [],
    code = 0,
    timeoutMs = 120000,
    during,
    streams,
  }: {
    answers?: [string, string][];
    code?: number | null;
    timeoutMs?: number;
    during?: (child: ReturnType<typeof spawn>, signal: AbortSignal) => Promise<void>;
    /** #192: also collects each stream on its own (outside a PTY), for a command whose stdout is data. */
    streams?: { stdout: string; stderr: string };
  } = {}
) {
  const interactive = answers.length > 0;
  const cli = env.CH_TEST_READONLY_LEAN
    ? [
        '/usr/bin/nice',
        '-n',
        '10',
        '/usr/bin/ionice',
        '-c3',
        '/usr/bin/bwrap',
        '--bind',
        '/',
        '/',
        '--dev-bind',
        '/dev',
        '/dev',
        '--ro-bind',
        env.CH_TEST_READONLY_LEAN,
        env.CH_TEST_READONLY_LEAN,
        '--',
        layout.canonical,
        ...args,
      ]
    : [layout.canonical, ...args];
  const child = spawn(
    interactive ? 'script' : cli[0]!,
    interactive ? ['-qefc', `stty cols 80 rows 40; exec ${cli.map(quote).join(' ')}`, '/dev/null'] : cli.slice(1),
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  let output = '',
    stage = 0,
    offset = 0,
    noticeScan = 0,
    offerFrom: number | null = null;
  const harnessOffers = () => {
    for (;;) {
      if (offerFrom === null) {
        const notice = /is older than the supported version|isn't installed or isn't on PATH/.exec(
          output.slice(noticeScan)
        );
        if (!notice) return;
        offerFrom = noticeScan = noticeScan + notice.index + notice[0].length;
      }
      if (!output.slice(offerFrom).includes('now? This runs: npm install')) return;
      offerFrom = null;
      child.stdin.write('\r');
    }
  };
  // #193: once a policy has novelty lanes, the synthetic probe finds Opus 5.6 in the plan and setup asks whether a run it
  // declines continues on the ordinary route. A case that does not script that question keeps its default.
  // These manual check cases opt out of checks after a solve.
  let checksScan = 0;
  let fallbackScan = 0;
  const fallbackOffers = () => {
    for (;;) {
      const at = output.indexOf('◆  If Opus 5.6 declines a problem', fallbackScan);
      if (at < 0) return;
      fallbackScan = at + 1;
      child.stdin.write('\r');
    }
  };
  // 0.1.35: setup offers a person's own OpenAlex key last. Its default is no.
  let keyScan = 0;
  const receive = (bytes: Buffer) => {
    output += String(bytes);
    if (interactive) {
      harnessOffers();
      fallbackOffers();
      const key = output.indexOf('◆  Add your own OpenAlex key?', keyScan);
      if (key >= 0) {
        keyScan = key + 1;
        child.stdin.write('\r');
      }
      const check = output.indexOf('◆  After a run solves', checksScan);
      if (check >= 0) {
        checksScan = check + 1;
        child.stdin.write('n');
      }
    }
    const expected = answers[stage];
    if (expected && output.slice(offset).includes(expected[0])) {
      offset = output.length;
      stage++;
      child.stdin.write(expected[1]);
    }
  };
  child.stdout.on('data', receive);
  child.stderr.on('data', receive);
  if (streams) {
    child.stdout.on('data', (bytes: Buffer) => void (streams.stdout += String(bytes)));
    child.stderr.on('data', (bytes: Buffer) => void (streams.stderr += String(bytes)));
  }
  const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
  const controller = new AbortController();
  let controlError: unknown;
  const monitor =
    during &&
    Promise.resolve()
      .then(() => during(child, controller.signal))
      .catch((error) => {
        if (!controller.signal.aborted) {
          controlError = error;
          child.kill('SIGTERM');
        }
      });
  try {
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    controller.abort();
    await monitor;
    if (controlError) throw controlError;
    assert.equal(exit, code, output);
    assert.equal(stage, answers.length, output);
    return output;
  } finally {
    controller.abort();
    await monitor;
    clearTimeout(timer);
    child.stdin.end();
    if (child.exitCode === null) child.kill('SIGTERM');
  }
}

// A writer can be between writes of one NDJSON record. Parse only committed newline-terminated rows.
const auditEntries = (text: string) =>
  text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
/** #134: setup reads each enabled harness's version (`--version`, nothing else); no other native process runs. */
/** go-v2.55: a row of the model-access probe `setup` and `check` run (Mythos 5.2), which is not research. */
const modelAccessProbe = (row: { cwd?: unknown; evidence?: unknown }) =>
  [row.cwd, row.evidence].some(
    (place) => typeof place === 'string' && /\/route-checks\/[^/]+\/model-access-[^/]+\//u.test(place + '/')
  );
/** Research only: without the harness's version probes and the model-access probe. */
const withoutHarnessProbes = <T extends { args?: unknown; cwd?: unknown }>(rows: T[]) =>
  rows.filter(
    (row) =>
      !modelAccessProbe(row) &&
      !(
        Array.isArray(row.args) &&
        row.args.length === 1 &&
        row.args[0] === '--version' &&
        typeof row.cwd === 'string' &&
        row.cwd.endsWith('/harness-probe')
      )
  );

test('active audit polling ignores an unfinished tail but refuses corrupt complete rows', () => {
  assert.deepEqual(auditEntries('{"kind":"launch"}\n{"kind":"dispa'), [{ kind: 'launch' }]);
  assert.deepEqual(auditEntries('{"kind":"dispatch"}'), []);
  assert.deepEqual(auditEntries('{"kind":"dispatch"}\n'), [{ kind: 'dispatch' }]);
  assert.throws(() => auditEntries('{broken}\n'), SyntaxError);
});

/** Independent installed-client state for recovery cases; login and setup still use the real CLI and PTY. */
/** go-v2.82: a GO's own known-result step searches the DOI registry. It made no other lookup; start the log afresh. */
async function searchedRegistryOnly(replay: string) {
  const hosts = (await fs.readFile(replay, 'utf8')).trim().split('\n');
  assert.deepEqual([...new Set(hosts)], ['api.datacite.org']);
  await fs.unlink(replay);
}

async function recoveryClient(
  f: LaunchFixture,
  noveltyReplay?: string,
  clockOffset = 0,
  guest = false,
  guestGo = false,
  suffix = '',
  /** #157: several work types are active, so setup asks for one (Enter keeps the stored one). */
  severalWorkTypes = false,
  /** #192: the home only, signed out and never set up; the test runs the first command itself. */
  bare = false
) {
  const home = path.join(f.scratch, 'home' + suffix),
    cwd = path.join(f.scratch, 'workspace' + suffix),
    bin = path.join(f.scratch, 'native' + suffix);
  for (const directory of [home, cwd, bin]) await fs.mkdir(directory, { mode: 0o700 });
  const scenario = (value: Record<string, unknown>) =>
    fs.writeFile(path.join(bin, 'scenario.json'), JSON.stringify(value));
  await scenario(packagedScenario());
  await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}');
  await fs.copyFile(path.join(ROOT, 'test/fixtures/research-output.mjs'), path.join(bin, 'research-output.mjs'));
  for (const name of ['codex', 'claude']) {
    await fs.copyFile(path.join(ROOT, 'test/fixtures/native-provider.mjs'), path.join(bin, name));
    await fs.chmod(path.join(bin, name), 0o700);
  }
  const env = {
    ...tools.environment(),
    PATH: tools.searchPath(bin, layout.binDir),
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'),
    TERM: 'xterm',
    NO_COLOR: '1',
    NODE_OPTIONS: `--import ${JSON.stringify(path.join(ROOT, 'test/helpers/installed-api.mts'))}`,
    CH_TEST_BACKEND_PORT: String(f.port),
    CH_TEST_NETWORK_MARKER: path.join(f.scratch, 'network-denied.log'),
    CH_TEST_DROP_GUEST_CLAIM_ACK: path.join(home, 'drop-guest-claim'),
    ...(clockOffset ? { CH_TEST_HISTORICAL_CLOCK_OFFSET: String(clockOffset) } : {}),
    ...(noveltyReplay
      ? {
          CH_TEST_NOVELTY_REPLAY: noveltyReplay,
          CH_TEST_NOVELTY_MUTATION_BLOCK: noveltyReplay + '.mutation-block',
        }
      : {}),
  };
  const run = (args: string[], options: Parameters<typeof installed>[3] = {}) => installed(args, cwd, env, options);
  if (!guest && f.websiteOnly) {
    // This pre-existing fixture's historical configured actor has no browser identity.
    // Seed its actual signed development receipt; website auth has separate installed cases.
    const accounts = new LaunchAccounts(launchAccountFile(env));
    const client = { name: 'coldharvest' as const, version: '0.0.0-dev.0', contractRevision: researchContractRevision };
    const attempt = await accounts.loginAttempt(client);
    await accounts.loggedIn(
      await f.service.call('devLogin', {}, { ...launchMutation(attempt.idempotencyKey), client }, null, f.signal)
    );
  } else if (!guest) await run(['login']);
  const setupOutput = bare
    ? ''
    : await run(guestGo ? ['go'] : ['setup'], {
        answers: [
          // #157: a signed-out first `go` starts as a guest after the anonymous notice, which is its consent; so does a
          // signed-out `setup` (client-go E: its Continue accepts the Terms of Use). Signed in, setup asks the consent.
          guest ? ['Continue as a guest?', '\r'] : ['Contribute under this policy?', '\x1b[D\r'],
          // #157: a first `go` asks every first-run question, as setup does (the only active work type is not asked).
          ['Which providers do you want to use', guest ? ' \x1b[B\x1b[B \r' : '\r'],
          ...(severalWorkTypes ? ([['Work type to research', '\r']] as [string, string][]) : []),
          ['Where should we look by default', '\r'],
          ['Which provider should be the default', '\r'],
          ...(guestGo
            ? ([
                // #157 D: once ranked, the next candidate is named and started without a question.
                ['Run the route check before this attempt works?', '\r'],
              ] as [string, string][])
            : []),
        ],
      });
  const accounts = new LaunchAccounts(launchAccountFile(env));
  const account = bare ? null : (await accounts.active())!;
  const invocations = async () =>
    (await new LaunchJournal(launchJournalRoot(env)).load((account ?? (await accounts.active())!).accountId))
      .invocations;
  const audits = async () => auditEntries(await fs.readFile(path.join(bin, 'audit.ndjson'), 'utf8').catch(() => ''));
  return { run, scenario, invocations, audits, env, setupOutput, cwd };
}

test('installed setup asks about both automatic checks and keeps the answers here', { timeout: 90000 }, async (t) => {
  await withLaunchCoupled(t, async (f) => {
    const client = await recoveryClient(f);
    assert.match(client.setupOutput, /run a novelty check automatically/);
    assert.match(client.setupOutput, /run a Lean check automatically/);
    assert.match(client.setupOutput, /few minutes/);
    assert.match(client.setupOutput, /hour or more/);
    const accounts = new LaunchAccounts(launchAccountFile(client.env));
    assert.deepEqual(await accounts.checkDefaults(), { novelty: false, verify: false });
  });
});

test('installed refutation setup, a GO that ends at its start, interrupted target recovery and selected run', {
  timeout: 240_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const replay = path.join(f.scratch, 'refutation-novelty-lookups.log');
      const client = await recoveryClient(f, replay);
      const participant = () => f.collection('participants').findOne({ _id: f.account.participant.id });
      const websiteRefutationAvailability = async (active: boolean) => {
        const response = await f.readWebsiteWorkTypes();
        assert.equal(response.statusCode, 200, response.body);
        // The home's refutation page shows while refutations are offered, or while a public target holds one (server
        // 2026-12-13); this case has no public refutation, so the page follows the work type.
        assert.deepEqual(response.json(), { refuteClaim: active, refuteClaimPage: active });
      };
      const setup = (answer: string) =>
        client.run(['setup'], {
          answers: [
            ['Which providers do you want to use', '\r'],
            ['Work type to research', answer],
            ['Where should we look by default', '\r'],
            ['Which provider should be the default', '\r'],
          ],
        });

      assert.deepEqual((await participant()).workTypes, ['open_problem']);
      await websiteRefutationAvailability(false);
      assert.match(await client.run(['go', '--work-type', refuteClaimWorkType], { code: 2 }), /available work type/);
      assert.match(await client.run(['go', '--work-type', 'unsupported'], { code: 2 }), /available work type/);
      assert.deepEqual(withoutHarnessProbes(await client.audits()), []);
      const { activatePublication } = await import(
        pathToFileURL(path.join(f.server.root, 'scripts/policies-publish.mts')).href
      );
      await activatePublication(
        f.store,
        {
          revision: 'installed-refutation',
          refuteClaim: true,
          noveltyCheck: true,
          frontier: f.routes.map((route) => ({
            model: {
              ...route,
              modelId: `synthetic-${route.provider}`,
              effort: 'high',
              capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
            },
            thinking: 'provider_default',
            computation: f.server.defaultLaunchComputation(),
          })),
        },
        f.account.participant.id,
        1
      );
      await websiteRefutationAvailability(true);

      // #157: with two active work types setup asks for one, starting from the stored one (listed by label).
      const refuteOnly = await setup('\x1b[B\r');
      assert.match(refuteOnly, /Refute an accepted claim/);
      // #193: the policy now has novelty lanes, so setup checked the plan, found Opus 5.6, and asked (kept: on).
      assert.match(
        refuteOnly,
        /If Opus 5\.6 declines a problem, continue on (Mythos 5\.2 \(or Fable 5\.2\)|Fable 5\.2)\?/
      );
      assert.match(refuteOnly, /Retries the refused step in the same run\./);
      assert.notEqual((await new LaunchAccounts(launchAccountFile(client.env)).active())!.refusalFallback, false);
      assert.deepEqual((await participant()).workTypes, [refuteClaimWorkType]);
      await setup('\r');
      const kept = await participant();
      assert.deepEqual(kept.workTypes, [refuteClaimWorkType]);
      await client.run(['setup'], {
        code: 130,
        answers: [
          ['Which providers do you want to use', '\r'],
          ['Work type to research', '\x1b[A\r'],
          ['Where should we look by default', '\x03'],
        ],
      });
      assert.equal((await participant()).settingsRevision, kept.settingsRevision);

      const samples = outputFixtures();
      const source = {
        url: 'https://doi.org/10.5555/installed-refutation',
        sourceId: 'doi:10.5555/installed-refutation',
        role: 'original' as const,
        title: 'Synthetic arithmetic claims',
        locator: 'Theorem 3',
      };
      const statement = 'Every positive even integer is divisible by four.';
      const assumptions = 'The integer is positive and even.';
      const counterexample = '2 is positive and even, and its remainder modulo 4 is 2.';
      const copy = { ...source, url: 'https://example.org/second-edition.pdf' };
      const candidate = {
        ...samples.scout.outcome.candidates[0]!,
        workType: refuteClaimWorkType,
        title: 'Divisibility assertion',
        statement,
        assumptions,
        resolutionCriteria: 'Exhibit an integer satisfying both hypotheses whose remainder modulo 4 is nonzero.',
        successStandard: 'Disprove the exact cited assertion.',
        questionLocator: source.locator,
        sourceVersion: 'Second edition',
        authors: ['Synthetic Author'],
        documentedStatus: {
          ...samples.scout.outcome.candidates[0]!.documentedStatus,
          status: 'asserted',
          statement: 'Theorem 3 states the exact claim as a theorem.',
          sources: [source],
        },
        sources: [
          { ...source, url: 'https://example.org/earlier-edition', sourceId: null, locator: 'Theorem 1' },
          source,
          copy,
        ],
      };
      const scenario = (decisive: boolean) => {
        const current = packagedScenario() as { launchRoles: Record<string, any> };
        const answer = (role: string, research: unknown) => {
          current.launchRoles[role] = { ...current.launchRoles[role], research, submissions: [research] };
        };
        answer('scout', { ...samples.scout, outcome: { kind: 'candidates', candidates: [candidate] } });
        // #157: a refutation is described with `ch target`; the resolver states it exactly.
        answer('target_resolution', {
          ...samples.target_resolution,
          outcome: 'resolved',
          candidate: { ...candidate, difficulty: null, selectionRating: null },
        });
        answer('novelty', {
          ...current.launchRoles.novelty.research,
          retrieval: {
            ...samples.novelty.retrieval,
            sources: [
              {
                ...source,
                retrievedAt: samples.novelty.retrieval.checkedAt,
                finding: candidate.documentedStatus.statement,
                matchesExactStatement: true,
              },
            ],
            materialLeads: [
              {
                id: 'original-assertion',
                source,
                access: 'full_text',
                disposition: 'does_not_resolve',
                comparison: candidate.documentedStatus.statement,
              },
            ],
          },
        });
        if (decisive) {
          for (const role of ['compact_solve', 'inline_solve']) {
            const lane = current.launchRoles[role];
            const { research } = lane;
            for (const command of [...lane.bashCommands, ...lane.execCommands])
              if (command.write === 'notes.txt') command.writeText = counterexample + '\n';
            answer(role, {
              ...research,
              result: {
                ...research.result,
                outcome: 'standard_met',
                claimKind: 'refutation',
                claim: counterexample,
                scope: { coverage: 'full', description: 'The exact cited Theorem 3.', assumptions: [assumptions] },
                findings: [
                  {
                    ...research.result.findings[0],
                    kind: 'counterexample',
                    statement: counterexample,
                    checkedRange: null,
                  },
                ],
              },
            });
          }
        }
        return current;
      };

      // #157: a GO ranks only the seed inventory, which holds open problems: a refutation GO ends at its start,
      // saying so, and calls no model. A refutation is described with `ch target` instead.
      const refuteGo = await client.run(['go', '--work-type', refuteClaimWorkType]);
      assert.match(refuteGo, /Nothing to research: the selected work type has no seed inventory\./);
      // go-v2.55: setup asked the plan about Mythos 5.2 with one task of its own, kept apart from research.
      assert.ok((await client.audits()).some(modelAccessProbe));
      assert.deepEqual(withoutHarnessProbes(await client.audits()), []);
      const ended157 = (await client.invocations()).at(-1)!;
      assert.deepEqual((ended157.startRequest as { scouting: { workTypes: string[] } }).scouting.workTypes, [
        refuteClaimWorkType,
      ]);
      assert.equal(ended157.workflow!.closeReason, 'inventory_work_types');

      const hanging = scenario(false);
      hanging.launchRoles.target_resolution = { mode: 'hang' };
      await client.scenario(hanging);
      let interruptedOnDispatch = false;
      await client.run(['target'], {
        code: 130,
        answers: [
          ['Describe the problem you want to attempt', `${statement} (${source.title}, ${source.locator}).\x04`],
          ['Run the route check before this attempt works?', '\r'],
        ],
        during: async (child, signal) => {
          while (!signal.aborted) {
            if ((await client.audits()).some((event) => event.kind === 'dispatch' && !modelAccessProbe(event))) {
              // In a terminal, Ctrl+C reaches the command through its pseudo-terminal.
              interruptedOnDispatch = child.stdin!.write('\x03');
              return;
            }
            await delay(20, undefined, { signal });
          }
        },
      });
      assert.ok(interruptedOnDispatch, 'signal the installed command after its first provider dispatch');
      const beforeResume = await client.invocations();
      const interrupted = beforeResume.at(-1)!;
      assert.equal(interrupted.command, 'target');
      assert.equal(interrupted.workflow!.lease, null);
      await client.scenario(scenario(false));
      // go-v2.33 (U1b): the interrupted resolver's replacement is held for resume, which runs it with no question;
      // then the exact proposal is accepted.
      const resumed = await client.run(['resume'], {
        answers: [['Attempt exactly this target?', '\x1b[B\r']],
      });
      assert.doesNotMatch(resumed, /The resolver failed/);
      assert.match(resumed, ended);
      assert.match(resumed, /Refute an accepted claim\. Source edition: Second edition\./);
      assert.match(resumed, /Where the claim appears: Theorem 3/);
      // resume continued the interrupted invocation and started none. (#193: the GO before it may hold two, its start
      // naming Opus 5.6 that this policy does not offer, and the one retry on the ordinary route.)
      const resumedEntries = await client.invocations();
      assert.equal(resumedEntries.length, beforeResume.length);
      assert.equal(resumedEntries.at(-1)!.invocationId, interrupted.invocationId);
      const chosen = resumedEntries.at(-1)!.workflow!.selection!;
      const target = await f.collection('targets').findOne({ _id: chosen.targetId });
      const version = await f.collection('target_versions').findOne({ _id: chosen.targetVersionId });
      assert.equal(version.workType, refuteClaimWorkType);
      assert.equal(version.typeDetails.statementMarkdown, statement);
      assert.equal(version.typeDetails.assumptionsMarkdown, assumptions);
      assert.deepEqual((await participant()).workTypes, kept.workTypes);

      await client.scenario(scenario(true));
      const run = await client.run(['run', `CH-${target.targetNo}`]);
      assert.match(run, ended);
      // A refute_claim target's met standard is a refutation as stated (owner's outcome words, 2026-12-09).
      assert.match(run, /Refuted as stated · supported by critique \(exact target match\)/);
      const selectedRun = (await client.invocations()).at(-1)!.workflow!;
      assert.equal(selectedRun.selection?.targetVersionId, version._id);
      const findings = await f
        .collection('findings')
        .find({ runId: selectedRun.runId, kind: 'counterexample' })
        .toArray();
      assert.equal(findings.length, 2);
      for (const finding of findings) {
        assert.equal(finding.statement, counterexample);
        assert.equal(finding.evidenceArtifactIds.length, 1);
        const evidence = await f.collection('artifacts').findOne({ _id: finding.evidenceArtifactIds[0] });
        assert.equal(evidence.availability, 'centrally_available');
        assert.equal(
          evidence.sha256,
          createHash('sha256')
            .update(counterexample + '\n')
            .digest('hex')
        );
      }
      assert.equal(
        (await f.collection('target_summaries').findOne({ targetId: target._id })).standingOutcome,
        'standard_met'
      );

      const novelty = await client.run(['novelty', `CH-${target.targetNo}`, '--yes']);
      // N2b (go-v2.29): one binary answer for every work type. The emulated search reads no earlier work (only the
      // target's own source), so the card says none was read in full (the owner's CH-1 run); the index keeps the
      // contract's words.
      assert.match(novelty, /No earlier record found\nCoverage: No earlier work read in full\./);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const stored = (await index.read())?.find(({ attemptId }) => attemptId === selectedRun.id)?.noveltyCheck.at(-1);
      assert.ok(stored);
      assert.equal(
        stored.headline,
        "Couldn't find any record of someone else doing this proof/solution on the internet."
      );
      const reviews = (await client.audits()).filter(
        (entry) => entry.kind === 'dispatch' && entry.outputRole === 'novelty_check' && !modelAccessProbe(entry)
      );
      assert.equal(reviews.length, 2);
      for (const review of reviews) {
        const { request } = JSON.parse(await fs.readFile(path.join(review.evidence, 'prepared.json'), 'utf8'));
        const promptLines = request.user.split('\n');
        const input = JSON.parse(promptLines[promptLines.indexOf('Task input (JSON):') + 1]);
        assert.deepEqual(input, stored.input);
        assert.deepEqual(input.problem.refutation, {
          sourceVersion: 'Second edition',
          locator: 'Theorem 3',
          sourceUrl: source.url,
          bylineUrls: [source.url, copy.url],
        });
        assert.ok(input.searchInstructions);
        assert.match(input.searchInstructions, /earlier disproofs of the precise published assertion/);
        assert.equal(input.problem.statement, statement);
        assert.equal(input.problem.assumptions, assumptions);
        assert.equal(input.claim.statement, counterexample);
        assert.ok(input.lookups.some(({ query }: { query: string }) => /refutation/.test(query)));
        assert.ok(input.lookups.some(({ query }: { query: string }) => /counterexample/.test(query)));
        assert.ok(
          input.lookups.some(
            ({ service, query }: { service: string; query: string }) =>
              service === 'arXiv' && /divisibility/i.test(query) && !/refutation|counterexample/i.test(query)
          )
        );
      }
    },
    { wallClock: true, website: true }
  );
});

test('installed CLI / Fastify / isolated Mongo: go ranks the exported seed inventory, resumes across a refresh, and ends plainly with nothing left (#93, #157)', {
  timeout: 360_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      // CH's registry holds the field the seed's labels map to (the fixture's Mathematics discipline, with the
      // catalog's own lookup keys); the real exporter writes the synthetic open problems, and nothing else is in the
      // seed inventory.
      const { fieldLookupKeys } = await import(
        pathToFileURL(path.join(f.server.root, 'packages/db/src/launch/catalog.ts')).href
      );
      await f
        .collection('fields')
        .updateOne(
          { key: 'mathematics' },
          { $set: { lookupKeys: fieldLookupKeys({ key: 'mathematics', label: 'Mathematics', aliases: [] }) } }
        );
      const seed = await seedInventory(f);
      await seed.add({ n: 1, significance: 5 }, { n: 2, significance: 4 });
      assert.equal(await seed.export(), 2);
      // Login and setup in a real terminal: #157 setup no longer asks where go looks; go ranks the seed inventory.
      const client = await recoveryClient(f);
      const accounts = new LaunchAccounts(launchAccountFile(client.env));
      assert.equal((await accounts.active())!.targetSource, undefined);
      const samples = outputFixtures();
      const scout = (research: unknown, submissions: unknown[] = [research]) => {
        const current = packagedScenario() as { launchRoles: Record<string, any> };
        current.launchRoles.scout = { ...current.launchRoles.scout, research, submissions };
        return current;
      };
      const picks = (...ns: number[]) => ({
        ...samples.scout,
        outcome: {
          kind: 'inventory_picks',
          verdicts: ns.map((n) => ({
            partId: seedPartId(n),
            significanceAdjustment: 0,
            tractabilityAdjustment: 0,
            crowding: 'unknown',
            source: null,
            leanSuitability: 'unknown',
            reason: 'The seed prior matches the supplied problem.',
            // go-v2.27: every verdict states the estimate; a pick's repeats its selection rating.
            stars: 3,
            usableStatement: true,
          })),
          rankingSummary: 'The seed significance orders these equally tractable problems.',
          picks: ns.map((n) => ({
            partId: seedPartId(n),
            selectionRating: { stars: 3, rationale: 'A finite question with a clear standard.' },
            reason: 'High significance and little attention.',
          })),
        },
      });
      // What each scout dispatch was given, as the provider received it.
      const scoutPrompts = async () =>
        (await client.audits())
          .filter((entry) => entry.kind === 'dispatch')
          .map((entry) => JSON.stringify(entry.input))
          .filter((input) => input.includes('maxCandidates'));

      // 1. GO ranks the menu; Ctrl+C after the scout was dispatched.
      const hanging = scout(picks(1, 2));
      hanging.launchRoles.scout = { mode: 'hang' };
      await client.scenario(hanging);
      let interrupted = false;
      const first = await client.run(['go'], {
        code: 130,
        during: async (child, signal) => {
          while (!signal.aborted) {
            if ((await client.audits()).some((event) => event.kind === 'dispatch' && !modelAccessProbe(event))) {
              interrupted = child.kill('SIGINT');
              return;
            }
            await delay(20, undefined, { signal });
          }
        },
      });
      assert.ok(interrupted, 'signal the installed command after the scout was dispatched');
      assert.match(first, /Ranking 2 candidates…/);
      assert.doesNotMatch(first, /Searching the internet/);
      const started = (await client.invocations()).at(-1)!;
      assert.equal((started.startRequest as { targetSource?: string }).targetSource, 'inventory');
      const [pinned] = await scoutPrompts();
      assert.ok(pinned?.includes(seedPartId(1)) && pinned.includes(seedPartId(2)), 'the menu is in the scout prompt');
      // The interrupted scout is settled, and its replacement is held for resume (go-v2.33, U1b) with the same
      // instructions: the same pinned menu, in the same cycle, with no offer cooling.
      const scoutTasks = () =>
        f
          .collection('task_operations')
          .find({ workflowId: started.workflow!.id, 'profile.role': 'scout' })
          .sort({ createdAt: 1 })
          .toArray();
      const before = await scoutTasks();
      assert.deepEqual(
        before.map((task: { settlement: { cause: string | null } }) => task.settlement.cause),
        ['participant_interrupted', null]
      );
      // The replacement ranks exactly the menu the interrupted scout was given.
      const [firstSource, nextSource] = await Promise.all(
        before.map(async ({ instructions }: { instructions: { id: string; sha256: string; byteLength: number } }) => {
          const bytes = await readArtifactBytes(
            f.service,
            f.account.receipt,
            instructions,
            instructions.byteLength,
            f.signal
          );
          return JSON.parse(bytes.toString('utf8')).context.targetSource;
        })
      );
      assert.equal(firstSource.mode, 'inventory');
      assert.equal(firstSource.menu.entries.length, 2);
      for (const entry of firstSource.menu.entries) assert.equal(entry.ranking.cooling, false);
      assert.deepEqual(nextSource, firstSource);

      // 2. The seed refreshes while the attempt is paused: part 1 is restated upstream, part 3 is new.
      await seed.change(1, {
        statement: { start: 0, end: 10, text: 'Is restated synthetic problem 1 true for every odd integer $n$?' },
      });
      await seed.add({ n: 3, significance: 5 });
      assert.equal(await seed.export(), 2);

      // 3. Resume retries the scout against the same pinned menu. K3 (go-v2.28): its first answer picks only the
      // significance-4 part while the significance-5 part it rated within reach is neither picked ahead nor ruled out;
      // the submit tool refuses it by path and rule with the located correction, and the scout submits again in
      // significance order. Its pick of the restated part is passed over; the other is promoted once, screened and
      // attempted.
      const outOfOrder = picks(1, 2);
      outOfOrder.outcome.picks = outOfOrder.outcome.picks.filter((p) => p.partId === seedPartId(2));
      await client.scenario(scout(picks(1, 2), [outOfOrder, picks(1, 2)]));
      const resumed = await client.run(['resume']);
      assert.match(resumed, ended);
      assert.match(resumed, /Ranking 2 candidates…\n/);
      assert.match(resumed, /Scouted 1 candidate\nScreening 1 candidate…\n/);
      const prompts = await scoutPrompts();
      assert.equal(prompts.length, 2);
      for (const prompt of prompts) {
        assert.ok(prompt.includes(seedPartId(1)) && prompt.includes(seedPartId(2)));
        assert.ok(
          !prompt.includes(seedPartId(3)),
          'the retry ranks the menu it was first given, not the refreshed one'
        );
        assert.ok(!prompt.includes('restated synthetic problem 1'));
      }
      // The scout that answered is the one pinned before the refresh.
      const scouts = await scoutTasks();
      assert.deepEqual(
        scouts.map((task: { _id: string }) => task._id),
        before.map((task: { _id: string }) => task._id)
      );
      assert.equal(scouts[1].state, 'returned');
      // K3: the scout ran at the policy's own scout effort (the build's default, medium), the solve at its route's.
      assert.deepEqual(
        scouts.map((task: { profile: { model: { effort: string } } }) => task.profile.model.effort),
        ['medium', 'medium']
      );
      const solves = await f
        .collection('task_operations')
        .find({ workflowId: started.workflow!.id, 'profile.role': 'solve' })
        .toArray();
      assert.ok(solves.length > 0, 'the promoted target reached a solve');
      // The fixture's routes run at high (policy revision 21's at max): a solve keeps its route's effort.
      for (const solve of solves) assert.equal(solve.profile.model.effort, 'high');
      // The menu scout's delivered grammar has no search candidates, and the out-of-order answer was refused with
      // the significance-first correction before the corrected one was accepted.
      const submitLog = (
        await Promise.all(
          (
            await fs.readdir(client.env.HOME!, { recursive: true })
          )
            .filter((name) => name.endsWith('submissions.ndjson'))
            .map((name) => fs.readFile(path.join(client.env.HOME!, name), 'utf8'))
        )
      ).join('');
      assert.match(submitLog, /"significance_first"/);
      const scoutInstructions = JSON.parse(
        (
          await readArtifactBytes(
            f.service,
            f.account.receipt,
            scouts[1].instructions,
            scouts[1].instructions.byteLength,
            f.signal
          )
        ).toString('utf8')
      );
      const variants = scoutInstructions.grammar.schema.properties.outcome.anyOf as {
        properties: Record<string, unknown>;
      }[];
      assert.ok(variants.every((variant) => !('candidates' in variant.properties)));
      assert.deepEqual(scoutInstructions.context.targetSource.menu.entries.length, 2);
      const promotions = await f.collection('inventory_promotions').find({}).toArray();
      assert.deepEqual(
        promotions.map((p: { partId: string }) => p.partId),
        [seedPartId(2)]
      );
      const workflow = (await client.invocations()).at(-1)!.workflow!;
      assert.equal(workflow.selection!.targetVersionId, promotions[0].targetVersionId);
      assert.notEqual(workflow.runId, null, 'the promoted target was admitted to a run');
      // The exact menu and the promotion evidence are recoverable: the promotion names the scout task whose pinned
      // instructions hold the menu, and the menu's digest.
      assert.equal(promotions[0].taskId, scouts[1]._id);
      assert.equal(promotions[0].workflowId, started.workflow!.id);
      const instructions = await f.collection('artifacts').findOne({ _id: scouts[1].instructions.id });
      assert.equal(instructions?.sha256, scouts[1].instructions.sha256, 'the pinned scout instructions are retained');
      const version = await f.collection('target_versions').findOne({ _id: promotions[0].targetVersionId });
      assert.match(version.typeDetails.statementMarkdown, /synthetic inventory problem 2/);
      const row = await f.collection('inventory').findOne({ _id: seedPartId(2) });
      assert.equal(promotions[0].contentSha256, row.contentSha256);
      assert.equal(promotions[0].menuSha256, nextSource.menu.sha256);

      // 4. #157: a one-off field with no seed inventory ends the attempt at its start and says so; nothing searches
      // the internet instead, and no model is called.
      await addDiscipline(f, 'physics', 'Physics');
      await client.scenario(packagedScenario());
      const elsewhere = await client.run(['go', '--field', 'physics']);
      // #189: a one-off selection is never broadened, and its end says so without the advice to widen the settings.
      assert.match(
        elsewhere,
        /Nothing eligible matches your selection: no open problem in the selected fields and subfields is left in the seed inventory for this attempt\./
      );
      assert.doesNotMatch(elsewhere, /Searching the internet|Scouting/);
      assert.equal((await scoutPrompts()).length, 2);

      // 5. #157: an internet search an earlier setup chose is no longer honored: go asks for the inventory.
      const held = (await accounts.active())!;
      await accounts.update(held.accountId, { targetSource: 'internet' });

      // 6. A one-off selection of a work type the inventory does not hold ends the attempt at its start, saying so.
      const { activatePublication } = await import(
        pathToFileURL(path.join(f.server.root, 'scripts/policies-publish.mts')).href
      );
      await activatePublication(
        f.store,
        {
          revision: 'installed-inventory-refutation',
          refuteClaim: true,
          frontier: f.routes.map((route) => ({
            model: {
              ...route,
              modelId: `synthetic-${route.provider}`,
              effort: 'high',
              capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
            },
            thinking: 'provider_default',
            computation: f.server.defaultLaunchComputation(),
          })),
        },
        f.account.participant.id,
        1
      );
      // With refutation active too, setup asks for one work type: the stored open problem is kept.
      await client.run(['setup'], {
        answers: [
          ['Which providers do you want to use', '\r'],
          ['Work type to research', '\r'],
          ['Where should we look by default', '\r'],
          ['Which provider should be the default', '\r'],
        ],
      });
      assert.equal((await accounts.active())!.targetSource, 'internet');
      const refutation = await client.run(['go', '--work-type', refuteClaimWorkType]);
      assert.match(refutation, /Nothing to research: the selected work type has no seed inventory\./);
      assert.doesNotMatch(refutation, /Searching the internet|Scouting/);
      const last = (await client.invocations()).at(-1)!;
      const request = last.startRequest as { targetSource?: string; scouting: { workTypes: string[] } };
      assert.deepEqual([request.targetSource, request.scouting.workTypes], ['inventory', [refuteClaimWorkType]]);
      assert.equal(last.workflow!.closeReason, 'inventory_work_types');
      assert.equal((await scoutPrompts()).length, 2);
    },
    { wallClock: true, inventory: 0 }
  );
});

test('#189 installed go keeps to a one-off selection: unfiltered, one field, two fields, a subfield, mixed, empty and unknown', {
  timeout: 900_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const { fieldLookupKeys } = await import(
        pathToFileURL(path.join(f.server.root, 'packages/db/src/launch/catalog.ts')).href
      );
      const labels = { mathematics: 'Mathematics', physics: 'Physics', biology: 'Biology' } as const;
      for (const [key, label] of Object.entries(labels)) {
        await addDiscipline(f, key, label);
        await f
          .collection('fields')
          .updateOne({ key }, { $set: { lookupKeys: fieldLookupKeys({ key, label, aliases: [] }) } });
      }
      // The server's fixture (tests/launch-subfield-selection.integration.mts): a catalog subfield is known from ten
      // menu entries, so Combinatorics has ten; Algebra and Optics have too few to be known.
      const rows = (numbers: number[], discipline: keyof typeof labels, subfield: string | null) =>
        addInventory(f, numbers, labels[discipline], (base) => ({
          fields: { ...base.fields, original: [labels[discipline]], keys: [discipline], unmapped: [], subfield },
        }));
      const combinatorics = [1, 2, 10, 11, 12, 13, 14, 15, 16, 17];
      await rows(combinatorics, 'mathematics', 'Combinatorics');
      await rows([3], 'mathematics', 'Algebra');
      await rows([4], 'mathematics', null);
      await rows([5], 'physics', 'Optics');
      await rows([6], 'biology', 'Genetics');
      const all = [...combinatorics, 3, 4, 5, 6];

      const client = await recoveryClient(f);
      // The emulator answers each menu with full triage and picks its first part in sorted order (native-provider.mjs).
      // The menu each attempt's scout was pinned to, as the service built it.
      const menuOf = async (workflowId: string) => {
        const scouts = await f
          .collection('task_operations')
          .find({ workflowId, 'profile.role': 'scout' })
          .sort({ createdAt: 1 })
          .toArray();
        assert.ok(scouts.length, 'the attempt was given a scout');
        const instructions = JSON.parse(
          (
            await readArtifactBytes(
              f.service,
              f.account.receipt,
              scouts[0].instructions,
              scouts[0].instructions.byteLength,
              f.signal
            )
          ).toString('utf8')
        );
        return (instructions.context.targetSource.menu.entries as { partId: string }[]).map((e) => e.partId).sort();
      };
      const promoted = async () =>
        new Set(
          (await f.collection('inventory_promotions').find({}).toArray()).map((p: { partId: string }) => p.partId)
        );
      // Each selection: the menu holds exactly the selected problems not yet promoted by an earlier attempt, a
      // problem from it is started, and the start request carries the selection as typed.
      const selects = async (args: string[], expected: number[], scouting: object | null) => {
        const before = await promoted();
        const open = expected.map(inventoryPartId).filter((id) => !before.has(id));
        const listed = expected.map(inventoryPartId).sort();
        await client.scenario(packagedScenario());
        const output = await client.run(['go', ...args]);
        const last = (await client.invocations()).at(-1)!;
        assert.deepEqual((last.startRequest as { scouting: unknown }).scouting, scouting, args.join(' '));
        const menu = await menuOf(last.workflow!.id);
        assert.ok(
          menu.every((id) => listed.includes(id)) && open.every((id) => menu.includes(id)),
          `${args.join(' ')}: menu ${menu.join(', ')}`
        );
        const now = [...(await promoted())].filter((id) => !before.has(id));
        assert.deepEqual(now, [menu[0]], `${args.join(' ')} started the first problem on its menu`);
        return output;
      };
      const stored = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const storedFields = (stored as { settings?: { preferences?: { fields?: { selection: string } } } }).settings
        ?.preferences?.fields;

      // 1. Unfiltered: the saved selection, exactly as before (setup's default scouts every field).
      if (storedFields?.selection !== 'named') await selects([], all, null);
      // 2. One field, counted whole.
      await selects(['--field', 'physics'], [5], { workTypes: ['open_problem'], fields: ['physics'] });
      // 3. Two fields.
      await selects(['--field', 'physics', '--field', 'biology'], [5, 6], {
        workTypes: ['open_problem'],
        fields: ['physics', 'biology'],
      });
      // 4. A subfield alone names its field, narrowed to it.
      const narrowed = await selects(['--subfield', 'mathematics.combinatorics'], combinatorics, {
        workTypes: ['open_problem'],
        fields: ['mathematics'],
        subfields: ['mathematics.combinatorics'],
      });
      assert.match(narrowed, /This run: Open problem · Mathematics › Combinatorics/);
      // 5. Mixed, as the homepage writes it: Combinatorics, or any of Physics. Problem 5 was started above, so a fresh
      // Physics problem 7 has to be on this menu beside the Combinatorics ones.
      await rows([7], 'physics', 'Optics');
      await selects(
        ['--field', 'mathematics', '--field', 'physics', '--subfield', 'mathematics.combinatorics'],
        [...combinatorics, 5, 7],
        { workTypes: ['open_problem'], fields: ['mathematics', 'physics'], subfields: ['mathematics.combinatorics'] }
      );
      // 6. A known subfield with nothing in it (a child field record): the attempt ends plainly at its start, with no
      // scout and no search; nothing is broadened to the rest of Mathematics.
      const mathematics = await f.collection('fields').findOne({ key: 'mathematics' });
      const child = { key: 'mathematics.number-theory', label: 'Mathematics / Number theory', aliases: [] };
      await f.collection('fields').insertOne({
        ...mathematics,
        _id: randomUUID(),
        ...child,
        lookupKeys: fieldLookupKeys(child),
        parentIds: [mathematics._id],
      });
      const empty = await client.run(['go', '--subfield', 'mathematics.number-theory']);
      assert.match(
        empty,
        /Nothing eligible matches your selection: no open problem in the selected fields and subfields is left in the seed inventory for this attempt\. Nothing else was searched\./
      );
      assert.doesNotMatch(empty, /Searching the internet|setup/);
      const ended = (await client.invocations()).at(-1)!.workflow!;
      assert.deepEqual([ended.status, ended.closeReason], ['completed', 'inventory_exhausted']);
      assert.equal(await f.collection('task_operations').countDocuments({ workflowId: ended.id }), 0);
      // 7. A subfield the service does not know (Algebra has one entry) starts nothing, and says so by name.
      const attempts = (await client.invocations()).length;
      const unknown = await client.run(['go', '--subfield', 'mathematics.algebra'], { code: 2 });
      assert.match(unknown, /Not an available subfield: mathematics\.algebra\. Nothing was started\./);
      assert.equal(await f.collection('workflows').countDocuments({ status: 'active' }), 0);
      assert.ok((await client.invocations()).length <= attempts + 1);
    },
    { wallClock: true, inventory: 0 }
  );
});

test('installed verify backfills candidates and asks for a cap before any provider dispatch', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      assert.match(await client.run(['verify']), /Nothing to verify/);
      assert.deepEqual(withoutHarnessProbes(await client.audits()), []);
      const routeScenario = packagedScenario();
      const routeOutput = { kind: 'formalize', summary: 'Synthetic route check.', files: [] };
      Object.assign(routeScenario.launchRoles as Record<string, unknown>, {
        formalize: {
          mode: 'no_retrieval',
          toolCalls: 0,
          research: routeOutput,
          submissions: [routeOutput],
          searchUsage: {
            input_tokens: 15,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 9,
          },
          submitUsage: {
            input_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 7,
          },
          postSubmitRawResponses: [
            {
              id: 'formalize-check',
              usage: {
                inputTokens: 10,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 10,
                reasoningOutputTokens: 0,
              },
            },
          ],
        },
      });
      await client.scenario(routeScenario);
      const route = await client.run(['check', '--verify']);
      // The server stages the first of its OpenAI formalizers, GPT-6.3 Astra since the owner's 2026-12-11 choice.
      assert.match(route, /gpt-6\.3-astra.*passed/);
      assert.match(route, /claude-mythos-5-2.*passed/);
      assert.match(route, /Lean formalization route check passed on the tested subscription routes/);
      assert.ok(route.includes(verificationRoutePass));
      const routeCalls = (await client.audits()).filter(({ kind }) => kind === 'dispatch');
      assert.equal(routeCalls.length, 2);
      assert.ok(routeCalls.every(({ input }) => JSON.stringify(input).includes('routeCheck')));
      assert.deepEqual(await client.invocations(), []);
      const research = packagedScenario();
      const solve = (
        research.launchRoles as {
          compact_solve: {
            bashCommands: Record<string, unknown>[];
            execCommands: Record<string, unknown>[];
            research: { files: { path: string }[] };
          };
        }
      ).compact_solve;
      const openaiProof = 'The OpenAI archive contains the synthetic proof.';
      const anthropicProof = 'The Anthropic archive contains a different synthetic proof.';
      solve.bashCommands.push({ command: 'printf proof > proof.md', write: 'proof.md', writeText: anthropicProof });
      solve.execCommands.push({
        arguments: { cmd: 'printf proof > proof.md' },
        write: 'proof.md',
        writeText: openaiProof,
      });
      solve.research.files.push({ path: 'proof.md' });
      const diagram = '![figure](data:image/png;base64,AAAA)';
      solve.bashCommands.push({ command: 'printf figure > solution.md', write: 'solution.md', writeText: diagram });
      solve.execCommands.push({
        arguments: { cmd: 'printf figure > solution.md' },
        write: 'solution.md',
        writeText: diagram,
      });
      solve.research.files.push({ path: 'solution.md' });
      await client.scenario(research);
      assert.match(await client.run(['go']), ended);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.resultsPath && attempt.eligibleResultId, JSON.stringify(attempt));
      await fs.unlink(noveltyIndexFile(client.env));
      // C8: verification holds every lane to the cap, so the reviewer opposite the Anthropic formalizer (the OpenAI
      // frontier model) needs a model this client prices. The solve above ran on the synthetic model.
      const { activatePublication } = await import(
        pathToFileURL(path.join(f.server.root, 'scripts/policies-publish.mts')).href
      );
      await activatePublication(
        f.store,
        {
          revision: 'installed-verify-priced-review',
          formalize: true,
          frontier: f.routes.map((route) => ({
            model: {
              ...route,
              modelId: route.provider === 'openai' ? 'gpt-6.2-astra' : `synthetic-${route.provider}`,
              effort: 'high',
              capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
            },
            thinking: 'provider_default',
            computation: f.server.defaultLaunchComputation(),
          })),
        },
        f.account.participant.id,
        1
      );
      const earlier = (await client.audits()).length;
      const preferences = await f.collection('participants').findOne({ _id: f.account.participant.id });
      assert.equal(preferences?.defaultProvider, 'openai');
      const result = await client.run(['verify'], {
        answers: [
          ['Verify which attempt?', '\r'],
          ['Choose the Lean formalizer', '\x1b[B\r'],
          // #92 B5: one question starts or declines (#179 W8l: a subscription's has no cap); declining stops before
          // any provider work.
          ['Start Lean verification?', '\x1b[B\r'],
        ],
      });
      // The card wraps the estimate at the terminal's width.
      assert.match(result.replace(/\r?\n│ +/g, ' '), /none yet: 0 comparable checks known on this machine, 3 needed/);
      assert.match(result, /Lean checks the formal proof/);
      assert.match(result, /Verification skipped/);
      const dispatches = (await client.audits()).slice(earlier).filter(({ kind }) => kind === 'dispatch');
      assert.equal(dispatches.length, 0);
      const root = path.join(path.dirname(launchJournalRoot(client.env)), 'verification', account.accountId);
      const [journal] = (await fs.readdir(root)).filter((name) => name.startsWith('verify-'));
      assert.ok(journal);
      const scope = JSON.parse(await fs.readFile(path.join(root, journal, 'scope.json'), 'utf8'));
      assert.equal(scope.draft.lanes.proof.profile.model.provider, 'anthropic');
      assert.equal(scope.draft.lanes.review.profile.model.provider, 'openai');
      assert.equal(scope.draft.lanes.review.profile.model.modelId, 'gpt-6.2-astra');
      assert.deepEqual(await f.collection('participants').findOne({ _id: f.account.participant.id }), preferences);
      const input = JSON.stringify(scope.informalProof);
      const selected = attempt.solves.find(({ resultRevisionId }) => resultRevisionId === attempt.eligibleResultId);
      assert.ok(selected?.provider === 'openai' || selected?.provider === 'anthropic');
      const [rightProof, otherProof] =
        selected.provider === 'openai' ? [openaiProof, anthropicProof] : [anthropicProof, openaiProof];
      // The card wraps its rows inside a border; read its text as one line.
      const card = result.replace(/[│╮╯]/gu, ' ').replace(/\s+/gu, ' ');
      assert.match(
        card,
        /Informal proof Saved proof for this result; some archived files were unavailable, unreadable, or too large/
      );
      assert.ok(input.includes(rightProof), 'the selected proof is retained for statement drafting');
      assert.ok(!input.includes(otherProof), 'the other solve proof stays out of verification');
      assert.ok(!input.includes(diagram), 'the uninspectable optional file stays out of the frozen inputs');
      await assert.rejects(fs.stat(path.join(root, journal, 'estimate-dispatch.json')), { code: 'ENOENT' });
      assert.equal((await index.read())![0]!.verified?.length, 0);
      await assert.rejects(fs.stat(path.join(attempt.resultsPath, 'lean')), { code: 'ENOENT' });
      assert.equal(await f.collection('verification_checks').countDocuments(), 0);
      await assert.rejects(fs.stat(client.env.CH_TEST_NETWORK_MARKER), { code: 'ENOENT' });
    },
    { wallClock: true, formalize: true }
  );
});

// 0.1.30: a busy account's journal, as 0.1.27 wrote it (the format is unchanged since), past 16 MB. Its next save
// compacts the settled attempts; every command reads them as before, and one damaged archive stops only its attempt.
test('installed commands read a 0.1.27 journal past 16 MB, compact it at its next save, and use it as before', {
  timeout: 480000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      const tree = async (root: string) => {
        const files = new Map<string, string>();
        const walk = async (dir: string) => {
          for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) await walk(full);
            else
              files.set(
                path.relative(root, full),
                createHash('sha256')
                  .update(await fs.readFile(full))
                  .digest('hex')
              );
          }
        };
        await walk(root);
        return files;
      };
      assert.match(await client.run(['go']), ended);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const first = (await client.invocations()).at(-1)!;
      const { targetNo } = await f.collection('targets').findOne({ _id: first.workflow!.selection!.targetId });
      assert.match(await client.run(['run', `CH-${targetNo}`, '--fresh']), ended);
      const second = (await client.invocations()).at(-1)!;
      const attempts = [first, second].map((entry) => entry.workflow!.id);
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      // What the commands make of the two attempts while the journal is whole: a copy of each, the run index sync
      // rebuilds, and publish.
      const observe = async (label: string) => {
        const copies: Map<string, string>[] = [];
        for (const attemptId of attempts) {
          const copy = path.join(f.scratch, `copy-${label}-${attemptId}`);
          assert.match(await client.run(['sync', '--path', copy, '--attempt', attemptId]), /./);
          copies.push(await tree(copy));
        }
        await fs.unlink(noveltyIndexFile(client.env));
        await client.run(['sync']);
        const rows = (await index.read())!
          .filter((row) => attempts.includes(row.attemptId))
          .map((row) => [row.attemptId, row.resultsPath, row.eligibleResultId])
          .sort();
        return { copies, rows, publish: await client.run(['publish']) };
      };
      const before = await observe('whole');
      assert.equal(before.rows.length, 2);
      assert.match(before.publish, /Nothing to publish/);
      assert.ok(before.copies.every((copy) => copy.size > 3));
      // As 0.1.27 left it: its writer stamp, and the first attempt's settled bookkeeping past 16 MB.
      const root = launchJournalRoot(client.env);
      const file = path.join(root, `${account.accountId}.json`);
      const stored = JSON.parse(await fs.readFile(file, 'utf8'));
      const entry = stored.invocations.find(
        (item: { invocationId: string }) => item.invocationId === first.invocationId
      );
      const model = entry.operations.find((operation: { state: string }) => operation.state === 'acknowledged');
      assert.ok(model, 'the attempt settled an operation');
      let size = Buffer.byteLength(JSON.stringify(stored));
      for (let n = 0; size < 18 * 1024 * 1024; n++) {
        const key = randomUUID();
        const operation = structuredClone(model);
        Object.assign(operation, { key, label: `${model.label}:earlier-${n}` });
        for (const part of [operation.body, operation.response])
          if (part && typeof part === 'object' && 'idempotencyKey' in part) part.idempotencyKey = key;
        entry.operations.push(operation);
        size += Buffer.byteLength(JSON.stringify(operation)) + 1;
      }
      await fs.writeFile(file, JSON.stringify(stored));
      await fs.writeFile(
        path.join(root, `${account.accountId}.writer.json`),
        JSON.stringify({ client: '0.1.27', contractRevision: 'go-v2.73' }),
        { mode: 0o600 }
      );
      // The next attempt reads it whole and saves: both earlier attempts are archived (neither is the latest, nor
      // the newest of its slot), and the journal is small again.
      assert.match(await client.run(['run', `CH-${targetNo}`]), ended);
      const third = (await client.invocations()).at(-1)!;
      const compacted = JSON.parse(await fs.readFile(file, 'utf8'));
      assert.deepEqual(
        compacted.invocations.map((item: { archived?: unknown }) => 'archived' in item),
        [true, true, false]
      );
      const after = (await fs.stat(file)).size;
      assert.ok(after < 1024 * 1024, String(after));
      const archives = path.join(root, `${account.accountId}.archive`);
      const names = (await fs.readdir(archives)).sort();
      assert.equal(names.length, 2);
      for (const name of names) assert.equal((await fs.stat(path.join(archives, name))).mode & 0o777, 0o600);
      t.diagnostic(`${(size / 1048576).toFixed(1)} MB -> ${(after / 1024).toFixed(0)} KB`);
      // Every command reads the archived attempts as it read them whole.
      const compactedView = await observe('compacted');
      assert.deepEqual(compactedView, before);
      assert.match(await client.run(['resume']), ended);
      // One damaged archive: what needs that attempt stops, naming it and the file; all else goes on.
      const damaged = path.join(archives, names.find((name) => name.startsWith(first.invocationId + '.'))!);
      const bytes = await fs.readFile(damaged);
      const changed = Buffer.from(bytes);
      changed[changed.length - 20]! ^= 1;
      await fs.writeFile(damaged, changed);
      const refused = await client.run(
        ['sync', '--path', path.join(f.scratch, 'copy-damaged'), '--attempt', attempts[0]!],
        { code: EXIT.setup }
      );
      assert.match(refused, /The archived records of one attempt on this machine are missing or damaged/);
      assert.ok(refused.includes(`Attempt: ${first.invocationId}.`), refused);
      assert.ok(refused.replace(/\s+│?\s*/g, '').includes(damaged.replace(/\s+/g, '')), refused);
      assert.match(refused, /Keep this file as it is; don't delete it\./);
      assert.doesNotMatch(refused, /corrupt|can't be read: the file is damaged/);
      const other = path.join(f.scratch, 'copy-other');
      await client.run(['sync', '--path', other, '--attempt', attempts[1]!]);
      assert.deepEqual(await tree(other), before.copies[1]);
      assert.match(await client.run(['resume']), ended);
      assert.match(await client.run(['publish']), /Nothing to publish/);
      assert.match(await client.run(['run', `CH-${targetNo}`]), ended);
      assert.notEqual((await client.invocations()).at(-1)!.invocationId, third.invocationId);
      // Verify reads only what the journal keeps in place: with that archive still damaged, it opens the attempt up to
      // its start question (its policy replaces the one with a publication lane, so it comes last).
      const { activatePublication } = await import(
        pathToFileURL(path.join(f.server.root, 'scripts/policies-publish.mts')).href
      );
      await activatePublication(
        f.store,
        {
          revision: 'installed-compacted-verify',
          formalize: true,
          frontier: f.routes.map((route) => ({
            model: {
              ...route,
              modelId: route.provider === 'openai' ? 'gpt-6.2-astra' : `synthetic-${route.provider}`,
              effort: 'high',
              capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
            },
            thinking: 'provider_default',
            computation: f.server.defaultLaunchComputation(),
          })),
        },
        f.account.participant.id,
        1
      );
      const dispatches = async () => (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      const dispatched = await dispatches();
      const verified = await client.run(['verify', first.workflow!.id], {
        answers: [
          ['Verify which attempt?', '\r'],
          ['Choose the Lean formalizer', '\x1b[B\r'],
          ['Start Lean verification?', '\x1b[B\r'],
        ],
      });
      assert.match(verified, /Verification skipped/);
      assert.equal(await dispatches(), dispatched);
      assert.deepEqual(await fs.readFile(damaged), changed, 'the damaged archive is kept as it is');
      await fs.writeFile(damaged, bytes);
      const restored = path.join(f.scratch, 'copy-restored');
      await client.run(['sync', '--path', restored, '--attempt', attempts[0]!]);
      assert.deepEqual(await tree(restored), before.copies[0]);
    },
    { wallClock: true, formalize: true, publish: true }
  );
});

const installedLean = process.env.COLDHARVEST_TEST_LEAN_ROOT;
const pricedVerificationFixture: NonNullable<Parameters<typeof withLaunchCoupled>[2]> = {
  wallClock: true,
  formalize: true,
  policyDrafts: (_server, drafts) => {
    const modelPolicy = drafts.find(({ kind }) => kind === 'models')!;
    const review = modelPolicy.content.frontier.find(
      ({ model }: { model: { provider: string } }) => model.provider === 'anthropic'
    );
    review.model.modelId = 'claude-sonnet-5-5';
    return drafts;
  },
};

// HW-C2 (go-v2.40): a participant verifies another's public candidate proof by its run number under the result lease.
test('HW-C2: installed verify <run> checks another participant’s public candidate proof and releases the lease', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      const research = packagedScenario();
      const solve = (
        research.launchRoles as {
          compact_solve: {
            bashCommands: Record<string, unknown>[];
            execCommands: Record<string, unknown>[];
            research: { files: { path: string }[] };
          };
        }
      ).compact_solve;
      const proof = 'The archived synthetic proof another participant verifies.';
      solve.bashCommands.push({ command: 'printf proof > proof.md', write: 'proof.md', writeText: proof });
      solve.execCommands.push({ arguments: { cmd: 'printf proof > proof.md' }, write: 'proof.md', writeText: proof });
      solve.research.files.push({ path: 'proof.md' });
      await client.scenario(research);
      assert.match(await client.run(['go']), ended);
      const me = f.account.participant.id;
      const history = await f
        .collection('invocation_history')
        .findOne({ ownerParticipantId: me, runId: { $ne: null } });
      assert.ok(history?.runId);
      const run = (await f.collection('runs').findOne({ _id: history.runId }))!;
      // The run becomes another participant's public candidate proof, listed past the public grace period.
      const owner = (await f.collection('participants').findOne({ _id: me }))!;
      const solverId = randomUUID();
      await f.collection('participants').insertOne({
        ...owner,
        _id: solverId,
        handle: 'lean-solver',
        handleKey: 'lean-solver',
        githubUserId: '424242',
        identityKind: 'github_account',
        roles: ['participant'],
      });
      await f
        .collection('runs')
        .updateOne(
          { _id: run._id },
          { $set: { ownerParticipantId: solverId, createdAt: new Date(Date.now() - 60 * 60_000) } }
        );
      await f
        .collection('invocation_history')
        .updateMany({ runId: run._id }, { $set: { ownerParticipantId: solverId } });
      await f.collection('results').updateMany({ runId: run._id }, { $set: { outcome: 'standard_met' } });
      const earlier = (await client.audits()).length;
      const output = await client.run(['verify', String(run.runNumber)], {
        answers: [
          ['Choose the Lean formalizer', '\r'],
          // Declining the start question stops before any provider work, and gives the result back at once.
          ['Start Lean verification?', '\x1b[B\r'],
        ],
      });
      assert.match(output, new RegExp('Run ' + run.runNumber + ' · CH-\\d+ · solved by lean-solver'));
      assert.match(output.replace(/[│╮╯]/gu, ' ').replace(/\s+/gu, ' '), /Solved by lean-solver · run \d+/);
      assert.match(output, /Verification skipped/);
      assert.equal((await client.audits()).slice(earlier).filter(({ kind }) => kind === 'dispatch').length, 0);
      // The draft is this participant's check of the solver's attempt; the informal proof is the public snapshot's.
      const draft = await f.collection('verification_drafts').findOne({ attemptId: history.workflowId });
      assert.equal(draft?.contributorId, me);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const root = path.join(path.dirname(launchJournalRoot(client.env)), 'verification', account.accountId);
      const [journal] = (await fs.readdir(root)).filter((name) => name.startsWith('verify-'));
      assert.ok(journal);
      const scope = JSON.parse(await fs.readFile(path.join(root, journal, 'scope.json'), 'utf8'));
      assert.equal(scope.context.attempt.attemptId, history.workflowId);
      assert.ok(JSON.stringify(scope.informalProof).includes(proof));
      assert.equal(scope.leanPath, path.join(await fs.realpath(root), 'others', history.workflowId, 'lean'));
      const lease = await f.collection('verification_leases').findOne({ _id: draft!.resultRevisionId });
      assert.ok(lease && lease.expiresAt.getTime() <= Date.now(), 'the declined check released the lease');
      assert.equal(await f.collection('verification_checks').countDocuments(), 0);
      await assert.rejects(fs.stat(client.env.CH_TEST_NETWORK_MARKER), { code: 'ENOENT' });
      // go-v2.66 (A2): the problem's public results, as `verify CH-N` reads them, list this run as someone else's
      // that can be checked now, with no Lean check on record.
      const targetRef = new RegExp('Run ' + run.runNumber + ' · (CH-\\d+) · solved by lean-solver').exec(output)![1]!;
      const listed = await f.service.call(
        'listVerificationTargets',
        { targetRef },
        undefined,
        account.receipt!,
        f.signal
      );
      assert.equal(listed.targetNo, Number(targetRef.slice(3)));
      const row = listed.results.find(({ runNumber }) => runNumber === run.runNumber);
      assert.deepEqual(
        [row?.attemptId, row?.own, row?.available, row?.lean, row?.outcome, row?.solver.label],
        [history.workflowId, false, true, null, 'standard_met', 'lean-solver']
      );
    },
    // Both lanes priced: an OpenAI formalizer with the Anthropic reviewer.
    pricedVerificationFixture
  );
});

// HB31 (go-v2.75): a participant checks another's listed public result for earlier work by its run number, from the
// public record only. The check is stored as theirs and credited to them; nothing reaches the solver's results folder or
// this machine's run index, and the report goes in the checker's own folder.
/** Makes every novelty reviewer of the installed command return this report. */
async function answerNovelty(client: Pick<Awaited<ReturnType<typeof recoveryClient>>, 'scenario'>, report: object) {
  const research = postSolveNoveltyOutputSchema.parse({ ...outputFixtures().novelty_check, ...report });
  const scenario = packagedScenario() as {
    launchRoles: Record<string, { cases?: { provider: string; scenario: Record<string, unknown> }[] }>;
  };
  for (const { scenario: lane } of scenario.launchRoles.novelty_check!.cases!)
    Object.assign(lane, { research, submissions: [research] });
  await client.scenario(scenario);
}

test('HB31: installed novelty <run> checks another participant’s public result, credited to the checker', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f, path.join(f.scratch, 'novelty-lookups.log'));
      assert.match(await client.run(['go']), ended);
      const me = f.account.participant.id;
      const history = await f
        .collection('invocation_history')
        .findOne({ ownerParticipantId: me, runId: { $ne: null } });
      assert.ok(history?.runId);
      const run = (await f.collection('runs').findOne({ _id: history.runId }))!;
      // The run becomes another participant's public result.
      const owner = (await f.collection('participants').findOne({ _id: me }))!;
      const solverId = randomUUID();
      await f.collection('participants').insertOne({
        ...owner,
        _id: solverId,
        handle: 'novelty-solver',
        handleKey: 'novelty-solver',
        githubUserId: '434343',
        identityKind: 'github_account',
        roles: ['participant'],
      });
      await f.collection('runs').updateOne({ _id: run._id }, { $set: { ownerParticipantId: solverId } });
      await f
        .collection('invocation_history')
        .updateMany({ runId: run._id }, { $set: { ownerParticipantId: solverId } });
      await f.collection('results').updateMany({ runId: run._id }, { $set: { outcome: 'standard_met' } });
      const other = owner.defaultProvider === 'openai' ? 'anthropic' : 'openai';
      // What the check must leave alone: every results folder here, and this machine's run index.
      const tree = async (folder: string): Promise<string[]> =>
        (await fs.readdir(folder, { recursive: true, withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map((entry) => path.join(entry.parentPath, entry.name));
      const snapshot = async () => {
        const files = await tree(client.cwd);
        const index = await fs.readFile(noveltyIndexFile(client.env), 'utf8').catch(() => null);
        return { files: await Promise.all(files.map(async (file) => [file, await fs.readFile(file, 'utf8')])), index };
      };
      const before = await snapshot();
      const output = await client.run(['novelty', String(run.runNumber), '--formalizer', other, '--yes']);
      // Before anything is spent: whose result it is, its last check, and that this one is public and credited.
      const lines = output.replace(/[│╮╯]/gu, ' ').replace(/\s+/gu, ' ');
      assert.match(output, new RegExp('Run ' + run.runNumber + ' · CH-\\d+ · solved by novelty-solver'));
      assert.match(output, /No novelty check on record\./);
      assert.ok(output.includes('This check will be public: run ' + run.runNumber + '’s page credits it to you ('));
      const check = await f.collection('novelty_checks').findOne({ attemptId: history.workflowId });
      assert.equal(check?.ownerParticipantId, me);
      assert.equal(await f.collection('novelty_checks').countDocuments(), 1);
      // The card names the run's novelty as the service decides it now, in the website's words. One usable report that
      // found nothing reads as nothing found on both, with who searched said plainly (the owner, 2026-12-13).
      assert.doesNotMatch(lines, /Search incomplete|second report is required/);
      assert.match(lines, /Searched by (?:OpenAI|Anthropic) only\./);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const { target } = await f.service.call('findNoveltyTarget', {}, undefined, account.receipt!, f.signal, {
        run: String(run.runNumber),
      });
      assert.deepEqual([target.own, target.attemptId, target.newest?.by.mine], [false, history.workflowId, true]);
      const label = runNoveltyLabel(target);
      assert.ok(label);
      assert.ok(lines.includes('Run ' + run.runNumber + ': ' + label), lines);
      // The report is in this checker's own folder for that result; results folders and the run index are untouched.
      const root = path.join(path.dirname(launchJournalRoot(client.env)), 'novelty-checks', account.accountId);
      const reports = await fs.readdir(path.join(root, 'others', history.workflowId));
      assert.equal(reports.length, 1);
      assert.match(reports[0]!, /^novelty-.+\.md$/);
      assert.deepEqual(await snapshot(), before);
      // Checked again without --yes, it says the newest check was the reader's and asks first, with No as the answer
      // given by default; nothing runs.
      const audited = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      const again = await client.run(['novelty', String(run.runNumber), '--formalizer', other], {
        answers: [['already has a novelty check. Check it for earlier work again', '\r']],
      });
      assert.match(again, /Newest novelty check \d{4}-\d{2}-\d{2} by you/);
      assert.match(again, /Novelty check skipped/);
      assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, audited);
      assert.equal(await f.collection('novelty_checks').countDocuments(), 1);
      // A check whose delivery failed is finished by `sync`, which writes its readable report beside the first.
      const blocked = client.env.CH_TEST_NOVELTY_MUTATION_BLOCK!;
      await fs.writeFile(blocked, 'deliver');
      const doi = '10.5281/zenodo.42';
      const failed = await client.run(
        ['novelty', String(run.runNumber), '--formalizer', other, '--doi', doi, '--yes'],
        { code: 4 }
      );
      assert.match(failed, /evidence was retained.*sync.*without running providers/);
      await fs.unlink(blocked);
      await fs.unlink(blocked + '.observed');
      const dispatched = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      const synchronized = await client.run(['sync']);
      assert.match(synchronized, /Recovered a stored novelty check/);
      assert.match(synchronized, /Full report/);
      assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, dispatched);
      assert.equal((await fs.readdir(path.join(root, 'others', history.workflowId))).length, 2);
      const checks: { _id: string; ownerParticipantId: string }[] = await f
        .collection('novelty_checks')
        .find({ attemptId: history.workflowId })
        .toArray();
      assert.deepEqual(
        checks.map(({ ownerParticipantId }) => ownerParticipantId),
        [me, me]
      );
      // The paper named with --doi was looked for in the second and could not be opened, so a copy may be supplied. While
      // the solver has no check of their own anyone's settles it, so nothing is said of whose does.
      if (!(await sandboxExtractor.missing(AbortSignal.timeout(60_000)))) {
        const file = path.join(f.scratch, 'copy.pdf');
        await fs.writeFile(
          file,
          syntheticPdf([wrapped(Array.from({ length: 60 }, (_, at) => 'lemma' + at.toString(36)))])
        );
        await answerNovelty(client, {
          suppliedPapers: [{ url: 'https://doi.org/' + doi, match: 'named_paper', note: 'Its title matches.' }],
        });
        const supplied = (
          await client.run([
            ...['novelty', String(run.runNumber), '--formalizer', other, '--update'],
            ...['--paper', doi, '--file', file, '--yes'],
          ])
        )
          .replace(/[│╮╯]/gu, ' ')
          .replace(/\s+/gu, ' ');
        assert.match(supplied, /Its one page will be read\./);
        assert.match(supplied, /it is the paper\. Its title matches\./);
        assert.doesNotMatch(supplied, /only the solver’s own check can clear those/);
        const last = await f
          .collection('novelty_checks')
          .findOne({ attemptId: history.workflowId }, { sort: { checkedAt: -1 } });
        assert.equal(last?.ownerParticipantId, me);
      }
      // No check reaches this machine's run index.
      const index = await fs.readFile(noveltyIndexFile(client.env), 'utf8').catch(() => '');
      assert.ok(checks.every(({ _id }) => !index.includes(String(_id))));
      await assert.rejects(fs.stat(client.env.CH_TEST_NETWORK_MARKER), { code: 'ENOENT' });
    },
    { wallClock: true, noveltyCheck: true }
  );
});

// Lean-bound: alone on a 23 GB host it took 200 s, and six workers sharing the CPU pushed it past four minutes.
test('installed verify delivers a paid proof with a new project digest after reusing its statement', {
  timeout: 8 * 60_000,
  skip: installedLean ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to the pinned Lean fixture.',
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      assert.match(await client.run(['go']), ended);
      await installRecordLean(client);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId);
      const scenario = recordVerificationScenario({
        header: 'module\nimport Mathlib.Data.Nat.Basic\n',
        type: '(List.range 20).length = 20',
        proof: 'by decide',
        summary: 'The list has twenty entries.',
        hypotheses: 'None.',
        moduleSyntax: true,
      });
      await client.scenario({
        ...scenario,
        launchRoles: {
          ...(scenario.launchRoles as Record<string, unknown>),
          formalize: publicationPhase('missing-proof', {
            kind: 'formalize',
            summary: 'Missing proof module.',
            files: ['Missing.lean'],
          }),
        },
      });
      const verify = () => client.run(['verify', attempt.attemptId, '--yes'], { timeoutMs: 150_000 });
      assert.match(await verify(), /Lean verification incomplete/);
      const failed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(failed.proofExecutions.length, 1);
      assert.ok(failed.toolchain && failed.review);
      const dispatches = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      await client.scenario(scenario);
      assert.match(
        await verify(),
        /it reuses the statement approved in check[\s\S]*Model review · matches the problem as stated/
      );
      const passed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(passed.reusedApprovalFrom, failed.id);
      assert.notEqual(passed.toolchain!.toolchainSha256, failed.toolchain.toolchainSha256);
      assert.deepEqual(passed.review, failed.review);
      assert.equal(passed.proofExecutions.length, 1);
      assert.ok(passed.spendMicrousd && passed.spendMicrousd === passed.proofExecutions[0]!.spendMicrousd);
      assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, dispatches + 1);
    },
    pricedVerificationFixture
  );
});

/** A novelty check started, delivered and finished through the service, with no provider call. */
async function finishedNoveltyCheck(
  f: LaunchFixture,
  account: NonNullable<Awaited<ReturnType<LaunchAccounts['active']>>>,
  attemptId: string,
  resultRevisionId: string
) {
  const receipt = account.receipt!;
  // go-v2.66: a start carries the leads of the attempt's accepted screen, as the contract's own row.
  const { context } = await f.service.call('readNoveltyContext', { attemptId }, undefined, receipt, f.signal);
  const { screeningLeads } = await readArtifactJson(f.service, receipt, context, noveltyContextSchema, f.signal);
  const screened = screeningLeadLookup(screeningLeads ?? []);
  const started = await f.service.call(
    'startNoveltyCheck',
    {},
    {
      ...launchMutation(randomUUID()),
      attemptId,
      resultRevisionId,
      routes: account.settings.preferences.providers,
      lookupInput: { lookups: screened ? [screened] : [], lean: [] },
    },
    receipt,
    f.signal
  );
  for (const lane of started.lanes)
    await f.service.call(
      'deliverNoveltyCheck',
      { checkId: started.id },
      {
        ...launchMutation(randomUUID()),
        provider: lane.profile.model.provider,
        output: outputFixtures().novelty_check,
        failure: null,
        spendMicrousd: 1,
      },
      receipt,
      f.signal
    );
  await f.service.call('finishNoveltyCheck', { checkId: started.id }, launchMutation(randomUUID()), receipt, f.signal);
  return started;
}

/** A pass approved before the fidelity review, re-reviewed with this verdict; the blind judge says `faithful`. */
const rereviewsLegacyPass = (verdict: 'faithful' | 'stronger') => async (t: TestContext) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      assert.match(await client.run(['go']), ended);
      await installRecordLean(client);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId);
      const scenario = recordVerificationScenario({
        header: 'module\nimport Mathlib.Data.Nat.Basic\n',
        type: '(List.range 20).length = 20',
        proof: 'by decide',
        summary: 'The list has twenty entries.',
        hypotheses: 'None.',
        moduleSyntax: true,
      });
      await client.scenario(scenario);
      const verify = () => client.run(['verify', attempt.attemptId, '--yes'], { timeoutMs: 150_000 });
      assert.match(await verify(), /Model review · matches the problem as stated/);
      const passed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(passed.review?.targetVerdict, 'faithful');
      // A publication names a novelty check as well as its pass: one finished through the service, as the publish
      // case below does, which the sync after the legacy pass brings into the index.
      const started = await finishedNoveltyCheck(f, account, attempt.attemptId, attempt.eligibleResultId);
      // The same pass as it was recorded before go-v2.42: no fidelity review (as the server's pre-upgrade fixture).
      const load = async (module: string) => import(pathToFileURL(path.join(f.server.root, module)).href);
      const [{ documentBase, insertLaunch, launchTransaction, requireLaunch }, { readLaunchJson, writeLaunchJson }] =
        await Promise.all([load('packages/db/src/launch/store.ts'), load('packages/db/src/launch/content.ts')]);
      const historicalId = await launchTransaction(f.store, async (session: unknown) => {
        const previous = await requireLaunch(f.store, 'verification_checks', passed.id, session);
        const stored = await readLaunchJson(f.store, verificationCheckSchema, previous.record, session);
        const checkedAt = new Date(previous.checkedAt.getTime() + 1);
        const { targetVerdict: _v, targetNote: _n, checklist: _c, ...review } = stored.review;
        // Nor a fidelity label (go-v2.57).
        const { backTranslation: dropped, fidelity: _fidelity, ...recorded } = stored;
        // A check from before the fidelity review had no back-translation, so its known spend has none of that
        // phase's receipts (go-v2.50 sums a check's spend over its distinct phase receipts).
        const translatedSpend = dropped
          ? [dropped.translation, dropped.judge].reduce(
              (sum: number, receipt: any) => sum + (receipt?.spendMicrousd ?? 0),
              0
            )
          : 0;
        const base = documentBase(checkedAt);
        const legacy = {
          ...recorded,
          id: base._id,
          checkedAt: checkedAt.toISOString(),
          review,
          spendMicrousd: recorded.spendMicrousd === null ? null : recorded.spendMicrousd - translatedSpend,
        };
        const record = await writeLaunchJson(f.store, legacy, session, {
          ownerParticipantId: previous.contributorId,
          kind: 'verification_check_view',
        });
        await insertLaunch(f.store, 'verification_checks', { ...previous, ...base, record, checkedAt }, session);
        return legacy.id as string;
      });
      assert.match(await client.run(['sync'], { timeoutMs: 120_000 }), /./);
      // VF2: only a published pass is re-reviewed; its local receipt names the legacy check.
      await index.recordPublication(
        attempt.attemptId,
        {
          repo: 'https://github.com/publication-fixture/legacy-pass-lean',
          createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          commit: 'a'.repeat(40),
          visibilityAtCreation: 'private',
          githubRepositoryId: 9001,
          verifyCheckId: historicalId,
          noveltyCheckId: started.id,
          email: null,
          provider: 'anthropic',
          model: 'fixture',
          spendUsd: null,
        },
        new AbortController().signal
      );
      if (verdict === 'stronger') {
        const { verify_review: review } = scenario.launchRoles as Record<string, any>;
        review.submissions = review.submissions.map((output: object) => ({ ...output, ...syntheticFidelity(verdict) }));
        review.research = review.submissions[0];
        await client.scenario(scenario);
      }
      const dispatches = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      const output = await verify();
      assert.match(output, /Re-reviewing the statement of check[\s\S]*Its proof stands unchanged/);
      assert.ok(
        output.includes(
          'Model review · ' +
            (verdict === 'stronger'
              ? 'proves more than asked; the full answer to the problem follows from it'
              : 'matches the problem as stated')
        ),
        output
      );
      const rereviewed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(rereviewed.rereviewedFrom, historicalId);
      assert.equal(rereviewed.inheritedProof, true);
      assert.equal(rereviewed.review?.targetVerdict, verdict);
      // The service's own record: it accepted the pass with the label that confirms it.
      const accepted = await launchTransaction(f.store, async (session: unknown) =>
        readLaunchJson(
          f.store,
          verificationCheckSchema,
          (await requireLaunch(f.store, 'verification_checks', rereviewed.id, session)).record,
          session
        )
      );
      assert.deepEqual(
        [accepted.status, accepted.fidelity?.label],
        ['passed', verdict === 'stronger' ? 'stronger' : 'matches']
      );
      assert.notEqual(rereviewed.review?.executionId, passed.review?.executionId);
      assert.deepEqual(rereviewed.proofExecutions, passed.proofExecutions);
      assert.deepEqual(rereviewed.statementExecution, passed.statementExecution);
      assert.deepEqual(rereviewed.toolchain, passed.toolchain);
      assert.equal(rereviewed.estimate, null);
      // VF2: the review, then the blind back-translation and its judge, are dispatched and billed: no estimate, draft
      // or proof.
      assert.equal(rereviewed.backTranslation?.judge?.verdict, 'faithful');
      assert.equal(
        rereviewed.spendMicrousd,
        rereviewed.review!.spendMicrousd! +
          rereviewed.backTranslation!.translation.spendMicrousd! +
          rereviewed.backTranslation!.judge!.spendMicrousd!
      );
      assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, dispatches + 3);
    },
    // The publication below names a novelty check, which the policy then offers.
    { ...pricedVerificationFixture, noveltyCheck: true }
  );
};

for (const [name, verdict] of [
  ['VF: installed verify re-reviews a pass approved before the fidelity review and inherits its proof', 'faithful'],
  ['go-v2.78 (CH-124317): installed verify confirms a re-review by its label where the two checks differ', 'stronger'],
] as const)
  test(
    name,
    {
      timeout: 8 * 60_000,
      skip: installedLean ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to the pinned Lean fixture.',
    },
    rereviewsLegacyPass(verdict)
  );

test('go-v2.52: installed verify passes a stronger statement whose catalog claim follows, proving more than asked', {
  timeout: 6 * 60_000,
  skip: installedLean ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to the pinned Lean fixture.',
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      assert.match(await client.run(['go']), ended);
      await installRecordLean(client);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId);
      const scenario = recordVerificationScenario({
        header: 'module\nimport Mathlib.Data.Nat.Basic\n',
        type: '(List.range 20).length = 20 ∧ (List.range 21).length = 21',
        proof: 'by decide',
        summary: 'The lists have twenty and twenty-one entries.',
        hypotheses: 'None.',
        moduleSyntax: true,
      });
      const roles = scenario.launchRoles as Record<string, any>;
      // The review and the blind judge agree that the type proves more than the catalog problem asks.
      roles.verify_review.submissions = roles.verify_review.submissions.map((output: object) => ({
        ...output,
        ...syntheticFidelity('stronger'),
      }));
      roles.verify_review.research = roles.verify_review.submissions[0];
      roles.verify_backjudge.submissions = roles.verify_backjudge.submissions.map((output: object) => ({
        ...output,
        verdict: 'stronger',
      }));
      roles.verify_backjudge.research = roles.verify_backjudge.submissions[0];
      await client.scenario(scenario);
      const output = await client.run(['verify', attempt.attemptId, '--yes'], { timeoutMs: 150_000 });
      // go-v2.57: labelled stronger; the reviewer's note on how the claim follows stays beside the label.
      assert.match(
        output,
        /Model review · proves more than asked; the full answer to the problem follows from it\n[\s\S]*Proves more than asked: Synthetic: the first conjunct/
      );
      const passed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(passed.status, 'passed');
      assert.equal(passed.review?.targetVerdict, 'stronger');
      assert.deepEqual(passed.review?.catalogClaim, {
        follows: true,
        note: 'Synthetic: the first conjunct is the catalog problem’s claim.',
      });
      assert.equal(passed.backTranslation?.judge?.verdict, 'stronger');
      const report = await fs.readFile(path.join(attempt.resultsPath!, 'verify.md'), 'utf8');
      assert.match(report, /Proves more than asked/);
      assert.match(report, /The full answer to the catalog problem follows from it/);
    },
    pricedVerificationFixture
  );
});

test('go-v2.66 (CH-5741): installed verify records a judge its provider refused; the run page says the judge was unavailable', {
  timeout: 6 * 60_000,
  skip: installedLean ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to the pinned Lean fixture.',
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      assert.match(await client.run(['go']), ended);
      await installRecordLean(client);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId);
      const scenario = recordVerificationScenario({
        header: 'module\nimport Mathlib.Data.Nat.Basic\n',
        type: '(List.range 20).length = 20',
        proof: 'by decide',
        summary: 'The list has twenty entries.',
        hypotheses: 'None.',
        moduleSyntax: true,
      });
      // The review approves; the blind judge's provider refuses the call (the reviewer's route, Claude here).
      const roles = scenario.launchRoles as Record<string, any>;
      roles.verify_backjudge = { ...roles.verify_backjudge, mode: 'refusal', refusalUsage: true };
      // HB33 (go-v2.77): the review's first call ends at the output cap, and it is done once more one effort lower.
      const capped = { effort: 'high', scenario: { submissions: [], cappedResponses: 1 } };
      roles.verify_review = { ...roles.verify_review, cases: [capped] };
      await client.scenario(scenario);
      // A refused session's spend is only a minimum (V1). On subscriptions the check goes on to its proof all the same.
      const output = await client.run(['verify', attempt.attemptId, '--yes'], { timeoutMs: 150_000 });
      assert.match(
        output,
        / hit its output limit on the statement review at high effort · trying once more at medium\n/
      );
      assert.match(output, /Judge unavailable \(provider refusal\)/);
      assert.doesNotMatch(output, /proof attempt 1\?|Run verify interactively/);
      // Lean passed; with no judge's verdict the card says the statement match is unconfirmed (0.1.23).
      assert.match(output, /Statement match unconfirmed: judge unavailable/);
      assert.match(output, /Proof: Passed local Lean check/);
      const passed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(passed.status, 'passed');
      assert.equal(passed.fidelity?.label, 'disputed');
      assert.equal(passed.backTranslation?.judge?.verdict, null);
      // The record says why, so the service never reads the missing verdict as a disagreement.
      assert.equal(passed.backTranslation?.judge?.stopped, 'provider_refusal');
      // The service holds both review calls, each at its real effort, and the check's total counts them.
      const { route, limitedBy } = passed.review!;
      assert.deepEqual([route.effort, limitedBy?.route], ['medium', { ...route, effort: 'high' }]);
      assert.ok(limitedBy!.spendMicrousd! > 0 && passed.spendMicrousd! > limitedBy!.spendMicrousd!);
      const run = await f.collection('runs').findOne({});
      const { readPublicRunDetail } = await import(
        pathToFileURL(path.join(f.server.root, 'packages/db/src/accounts/public-run-detail.ts')).href
      );
      const detail = await readPublicRunDetail(f.store, run.runNumber);
      assert.equal(detail?.verification.state, 'available');
      assert.equal(detail.verification.value.fidelity?.label, 'disputed');
      assert.deepEqual(detail.verification.value.fidelity?.blindUnavailable, {
        phase: 'backjudge',
        cause: 'provider_refusal',
      });
    },
    pricedVerificationFixture
  );
});

test('#192 W8b: installed verify --proof checks a supplied formalization: Lean first, then only its review, no formalizer', {
  timeout: 12 * 60_000,
  skip: installedLean ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to the pinned Lean fixture.',
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      // Its cited edition is answered here, by a page without the theorem.
      const client = await recoveryClient(f, path.join(f.scratch, 'novelty-lookups.log'));
      assert.match(await client.run(['go']), ended);
      await installRecordLean(client);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId);
      const type = '(List.range 20).length = 20';
      await client.scenario(
        recordVerificationScenario({
          header: 'module\nimport Mathlib.Data.Nat.Basic\n',
          type,
          proof: 'by decide',
          summary: 'The list has twenty entries.',
          hypotheses: 'None.',
          moduleSyntax: true,
        })
      );
      const folder = await fs.mkdtemp(path.join(scratch, 'supplied-'));
      const main = path.join(folder, 'Ranges.lean');
      const verification = path.join(folder, 'Verification.lean');
      const mainSource =
        'module\n\npublic import Mathlib.Data.Nat.Basic\n\npublic theorem rangeLength : ' + type + ' := by decide\n';
      await fs.writeFile(main, mainSource);
      await fs.writeFile(
        verification,
        'module\n\npublic import Ranges\n\ntheorem restated : ' + type + ' := rangeLength\n'
      );
      const output = await client.run(
        ['verify', attempt.attemptId, '--proof', main, '--proof', verification, '--yes'],
        {
          timeoutMs: 300_000,
        }
      );
      assert.match(output, /Supplied proof accepted by Lean · rangeLength/);
      // The real service accepted its checkpoint and finish: a supplied origin, no formalizer, no model drafting or proof.
      const passed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(passed.status, 'passed', passed.cause ?? undefined);
      assert.equal(passed.formalizer, null);
      assert.deepEqual(passed.statement?.origin, {
        kind: 'supplied',
        sourceSha256: verificationSha256(mainSource),
        declaration: 'rangeLength',
      });
      assert.deepEqual([passed.estimate, passed.statementExecution, passed.proofExecutions], [null, null, []]);
      assert.ok(passed.review && passed.backTranslation && passed.fidelity);
      const report = await fs.readFile(path.join(attempt.resultsPath!, 'verify.md'), 'utf8');
      assert.match(report, /Formalization supplied by the participant\./);

      // --citations: a premise that is a published theorem, not proved. The real service records the check as resting on
      // it; where the review finds the premise to be the claim itself, the check ends there, recorded without a proof.
      const commutes = '∀ a b : Nat, a + b = b + a';
      const cited = {
        paper: 'A. Author, On addition',
        theorem: 'Theorem 3.14',
        edition: 'Second edition',
        url: 'https://example.org/addition',
        statement: 'Addition of natural numbers commutes.',
      };
      const checkedClaim = 'The list has twenty entries, given that addition commutes.';
      const scope = { checked: checkedClaim, omissions: [], hypotheses: [{ binders: [1], ...cited }] };
      const citations = path.join(folder, 'citations.json');
      await fs.writeFile(
        citations,
        JSON.stringify({ checked: checkedClaim, premises: [{ premise: 'hComm', ...cited }] })
      );
      await fs.writeFile(
        main,
        'module\n\npublic import Mathlib.Data.Nat.Basic\n\n' +
          `public theorem rangeLength (hComm : ${commutes}) : 0 + ${type} := (hComm 0 _).trans (by decide)\n`
      );
      await fs.writeFile(
        verification,
        'module\n\npublic import Ranges\n\n' +
          `theorem restated (hComm : ${commutes}) : 0 + ${type} := rangeLength hComm\n` +
          `theorem witness : (∃ _h : (${commutes}), True) → ∃ _h : (${commutes}), True := id\n`
      );
      for (const verdict of ['unmatched', 'restates_claim'] as const) {
        const scenario = packagedScenario();
        Object.assign(scenario.launchRoles as Record<string, unknown>, {
          verify_review: publicationPhase('cited-review', {
            kind: 'verify_review',
            verdict: 'differs',
            note: 'The cited edition was not read.',
            scopeReview: { scope, assessments: [{ verdict, reason: 'The page has no such theorem.' }] },
            ...syntheticFidelity(),
          }),
        });
        await client.scenario(scenario);
        const files = ['--proof', main, '--proof', verification, '--citations', citations];
        const shown = await client.run(['verify', attempt.attemptId, '--again', ...files, '--yes'], {
          timeoutMs: 300_000,
        });
        const check = (await index.read())![0]!.verified!.at(-1)!;
        assert.deepEqual(check.statement?.scope, scope, shown);
        assert.equal(check.statement?.origin.kind, 'supplied');
        if (verdict === 'unmatched') {
          assert.equal(check.status, 'passed', check.cause ?? undefined);
          assert.equal(check.checker?.nonvacuity, 'conditional_witness');
          assert.equal(check.fidelity?.label, 'weaker');
          assert.match(shown, /weaker than asked: it rests on Theorem 3\.14 at https:\/\/example\.org\/addition/);
        } else {
          assert.deepEqual([check.status, check.checker], ['incomplete', null]);
          assert.match(check.cause!, /^The statement review refused a cited premise, so no proof was checked\./);
        }
      }
    },
    pricedVerificationFixture
  );
});

// Twelve installed verify runs, most of them Lean builds of 40-60 s each: alone on a 23 GB host this case took 595 s.
test('installed verify publishes exact client-attested Lean evidence and rebuilds history', {
  timeout: 15 * 60_000,
  skip: installedLean ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to the pinned Lean fixture.',
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      assert.match(await client.run(['go']), ended);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId && attempt.resultsPath);
      await installRecordLean(client);

      const header = 'module\nimport Mathlib.Data.Nat.Basic\n';
      const theorem = 'public theorem main : (List.range 20).length = 20 := by ';
      const statement = {
        kind: 'verify_statement',
        declaration: 'main',
        relativePath: 'Main.lean',
        source: header + theorem + 'sorry\n',
      };
      const restatement = 'module\nimport Main\ntheorem restatement : (List.range 20).length = 20 := main\n';
      const response = (id: string, outputTokens = 20) => ({
        id,
        usage: {
          inputTokens: 100,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens,
          reasoningOutputTokens: 0,
          totalTokens: 100 + outputTokens,
        },
      });
      const scripts = async (
        verdict: 'matches' | 'differs',
        main: string | null,
        withRestatement = true,
        proofTokens = 20,
        fixtureMode:
          | 'ordinary'
          | 'draft refusal'
          | 'collision'
          | 'reserved evidence'
          | 'missing listed source' = 'ordinary'
      ) => {
        const scenario = packagedScenario();
        const review = {
          kind: 'verify_review',
          verdict,
          note: 'Synthetic review of the retained type.',
          ...syntheticFidelity(verdict === 'matches' ? 'faithful' : 'different'),
        };
        const stage = (output: object, name: string) => ({
          mode: 'no_retrieval',
          toolCalls: 0,
          research: output,
          submissions: [output],
          postSubmitRawResponses: [response(name)],
          searchUsage: {
            input_tokens: 100,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 20,
          },
          submitUsage: {
            input_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 7,
          },
          commandUsage: {
            input_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 7,
          },
          noUsage: true,
        });
        const writes = [
          ...(main === null ? [] : [{ write: 'Main.lean', writeText: header + theorem + main + '\n' }]),
          ...(withRestatement
            ? [
                {
                  write: 'Verification.lean',
                  writeText:
                    main === 'native_decide'
                      ? restatement.replace('import Main', 'import Main\nimport tmp.Local')
                      : restatement,
                },
              ]
            : []),
        ];
        Object.assign(scenario.launchRoles as Record<string, unknown>, {
          verify_statement: stage(
            verdict === 'differs'
              ? {
                  ...statement,
                  source: statement.source.replace(
                    'import Mathlib.Data.Nat.Basic',
                    'import Mathlib.Data.Nat.Basic\nimport Helpful'
                  ),
                }
              : fixtureMode === 'draft refusal'
                ? { ...statement, source: statement.source.replace('sorry', 'native_decide') }
                : statement,
            'statement'
          ),
          verify_review: stage(review, 'review'),
          formalize: {
            ...stage(
              {
                kind: 'formalize',
                summary: 'Synthetic proof work.',
                files: [
                  ...writes.map(({ write }) => write),
                  ...(fixtureMode === 'missing listed source' ? ['Missing.lean'] : []),
                ],
              },
              'proof'
            ),
            postSubmitRawResponses: [response('proof', proofTokens)],
            execCommands:
              fixtureMode === 'collision'
                ? [
                    ...writes,
                    { write: 'Proof.lean', writeText: 'module\n' },
                    { write: 'proof.lean', writeText: 'module\n' },
                  ]
                : fixtureMode === 'reserved evidence'
                  ? [...writes, { write: 'Evidence/Statement.lean', createParent: true, writeText: 'module\n' }]
                  : main === 'native_decide'
                    ? [
                        ...writes,
                        { write: 'scratch-1.lean', writeText: 'temporary non-module notes' },
                        { write: '.ch-tmp/Probe.lean', writeText: 'module\n' },
                        { write: '.git/HEAD', createParent: true, writeText: 'ref: refs/heads/synthetic\n' },
                      ]
                    : writes,
            bashCommands: writes,
          },
        });
        await client.scenario(scenario);
      };
      const root = path.join(path.dirname(launchJournalRoot(client.env)), 'verification', account.accountId);
      const run = (code = 0) =>
        client.run(['verify', attempt.attemptId, '--yes'], { code, timeoutMs: 150000 }).catch(async (error: Error) => {
          for (const dir of await fs.readdir(root).catch(() => [])) {
            for (const name of [
              'estimate-receipt.json',
              'statement-receipt.json',
              'review-receipt.json',
              'proof-1/proof-receipt.json',
              'delivery.json',
            ]) {
              const retained = await fs.readFile(path.join(root, dir, name), 'utf8').catch(() => '');
              if (!retained) continue;
              error.message += '\n' + name + ' ' + retained.slice(0, 3000);
              const receipt = JSON.parse(retained);
              if (receipt.receipt) {
                const ledger = await fs
                  .readFile(
                    path.join(
                      root,
                      dir,
                      path.dirname(name),
                      name.startsWith('proof-') ? 'executions' : path.basename(name, '-receipt.json'),
                      receipt.receipt.executionId,
                      'usage-ledger.json'
                    ),
                    'utf8'
                  )
                  .catch(() => '');
                if (ledger) error.message += '\nusage ledger ' + ledger.slice(0, 3000);
              }
            }
          }
          throw new Error(error.message, { cause: error });
        });
      const marker = path.join(f.scratch, 'interrupt-verification-finish');
      Object.assign(client.env, { CH_TEST_INTERRUPT_VERIFICATION_FINISH: marker });
      const helpful = 'module\npublic theorem localHelp : True := trivial\n';
      await fs.mkdir(path.join(attempt.resultsPath, 'lean'));
      await fs.writeFile(path.join(attempt.resultsPath, 'lean', 'Helpful.lean'), helpful);
      await scripts('differs', null);
      await fs.writeFile(marker, 'before:');
      assert.match(await run(130), /Cancelled/);
      const firstPath = (await fs.readFile(marker + '.before', 'utf8')).trim();
      const first = firstPath.split('/').at(-2)!;
      const expire = async (id: string) => {
        const update = await f
          .collection('verification_drafts')
          .updateOne({ _id: id }, { $set: { expiresAt: new Date(0) } });
        assert.equal(update.matchedCount, 1);
      };
      await expire(first);
      await fs.writeFile(marker, 'before:' + firstPath);
      assert.match(await run(130), /Cancelled/);
      const secondPath = (await fs.readFile(marker + '.before', 'utf8')).trim().split('\n').at(-1)!;
      assert.notEqual(firstPath, secondPath);
      await expire(secondPath.split('/').at(-2)!);
      await fs.unlink(marker);
      const beforePublication = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      // go-v2.57 (Lean is the gate): the differing review no longer ends the check. Its statement goes to its proof
      // (already dispatched before the interruptions), which Lean fails on the drafted placeholder.
      assert.match(await run(3), /Lean verification failed[\s\S]*Forbidden Lean source mechanism: sorry/);
      const refused = (await index.read())![0]!.verified?.[0];
      assert.equal(refused?.review?.verdict, 'differs');
      // The reviewer found it different; the fixture's judge read it as the catalog problem: disputed.
      assert.equal(refused?.fidelity?.label, 'disputed');
      assert.ok(refused?.id && ![first, secondPath.split('/').at(-2)!].includes(refused.id));
      assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, beforePublication);
      assert.equal(
        await fs.readFile(path.join(attempt.resultsPath, 'lean', 'evidence', refused!.id, 'Helpful.lean'), 'utf8'),
        helpful
      );
      await fs.unlink(path.join(attempt.resultsPath, 'lean', 'Helpful.lean'));
      // go-v2.57: that statement reached its proof, so it stays in Main.lean (and in its evidence); it imports the file
      // just removed, so it goes too before the next draft.
      await fs.unlink(path.join(attempt.resultsPath, 'lean', 'Main.lean'));

      await scripts('matches', null, false, 20, 'draft refusal');
      assert.match(await run(3), /Lean verification failed[\s\S]*Forbidden Lean source mechanism: native_decide/);
      const rejectedDraft = (await index.read())![0]!.verified!.at(-1)!;
      assert.ok(rejectedDraft.statementExecution?.spendMicrousd);
      assert.equal(rejectedDraft.review, null);
      assert.equal(rejectedDraft.proofExecutions.length, 0);

      // This synthetic usage must cost more than the default $50 cap: until it is reached, a subscription goes on unasked.
      const costlyProofTokens = 1_500_000;
      await scripts('matches', 'exact rfl', false, costlyProofTokens);
      // #179 W8l: the recorded cause (the cap cannot admit another proof round) is said as a pause.
      assert.match(await run(3), /Paused before the next proof attempt\./);
      assert.equal(await f.collection('verification_checks').countDocuments(), 2);
      const beforeResume = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      await scripts('matches', 'sorry', false);
      const resumed = await client.run(['verify', attempt.attemptId], {
        answers: [
          ['Verify which attempt?', '\r'],
          ['Continue the saved verification of ', '\r'],
          // Enter goes on.
          ['Start proof attempt 2?', '\r'],
          ['Start proof attempt 3?', '\r'],
        ],
        code: 3,
        timeoutMs: 150000,
      });
      assert.match(resumed, /Lean verification failed[\s\S]*Forbidden Lean source mechanism: sorry/);
      assert.doesNotMatch(resumed, /Checking proof attempt 1 with Lean/);
      // #179 W8l: a subscription's resumed run says no amounts.
      assert.match(resumed, /Resuming verification\./);
      assert.doesNotMatch(resumed, /\$\d/);
      const afterResume = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      assert.equal(afterResume - beforeResume, 2);
      const partial = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(partial.proofExecutions.length, 3);
      assert.ok(partial.spendMicrousd! > 50_000_000);
      assert.ok(partial.capMicrousd > 50_000_000);
      const partialEvidence = path.join(attempt.resultsPath, 'lean', 'evidence', partial.id);
      const [before, after, repeated] = await Promise.all(
        partial.proofExecutions.map(async ({ executionId }) => {
          const record = JSON.parse(
            await fs.readFile(path.join(partialEvidence, 'evidence', 'phase-' + executionId + '.json'), 'utf8')
          );
          assert.equal(record.executionId, executionId);
          const files = record.checked.files as { relativePath: string; artifactPath: string; sha256: string }[];
          assert.ok(record.checked.elapsedMs >= 0 && Number.isInteger(record.checked.elapsedMs));
          const main = files.find(({ relativePath }) => relativePath === 'Main.lean')!;
          assert.ok(main.artifactPath);
          const exactMain = await fs.readFile(path.join(partialEvidence, main.artifactPath));
          assert.equal(verificationSha256(exactMain), main.sha256);
          const checker = files.find(({ relativePath }) => relativePath === 'evidence/checker.lean')!;
          return {
            main: exactMain.toString(),
            checker: checker.artifactPath,
            cause: record.checked.cause,
            user: record.user,
          };
        })
      );
      assert.equal(before!.main, header + theorem + 'exact rfl\n');
      assert.equal(after!.main, header + theorem + 'sorry\n');
      assert.equal(before!.cause, 'Verification.lean is missing.');
      assert.match(after!.cause, /Forbidden Lean source mechanism: sorry/);
      assert.equal(repeated!.main, after!.main);
      assert.equal(repeated!.cause, after!.cause);
      assert.match(repeated!.user, /Main\.lean:3: Forbidden Lean source mechanism: sorry/);
      assert.equal(before!.checker, after!.checker);
      assert.match(after!.user, new RegExp(verificationSha256(before!.main)));

      const failedProof = 'exact missingSyntheticProof';
      await scripts('matches', failedProof, true, costlyProofTokens);
      assert.match(await run(3), /Paused before the next proof attempt\.[\s\S]*publish the saved incomplete check/);
      const beforeClosing = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      assert.match(
        await client.run(['verify', attempt.attemptId], {
          answers: [
            ['Verify which attempt?', '\r'],
            // #92 B5: publishing the paused run is its own choice, second after continuing.
            ['Continue the saved verification of ', '\x1b[B\r'],
          ],
          timeoutMs: 150000,
        }),
        /Lean verification incomplete[\s\S]*Paused before the next proof attempt\./
      );
      assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, beforeClosing);
      const savedPartial = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(savedPartial.proofExecutions.length, 1);
      assert.ok(savedPartial.spendMicrousd! > 50_000_000);
      assert.equal(savedPartial.capMicrousd, 50_000_000);
      const savedEvidence = path.join(attempt.resultsPath, 'lean', 'evidence', savedPartial.id, 'evidence');
      const failedRound = JSON.parse(
        await fs.readFile(
          path.join(savedEvidence, 'phase-' + savedPartial.proofExecutions[0]!.executionId + '.json'),
          'utf8'
        )
      );
      assert.match(failedRound.checked.cause, /Lean build/);
      const build = failedRound.checked.files.find(
        ({ relativePath }: { relativePath: string }) => relativePath === 'evidence/build.log'
      );
      assert.deepEqual(Buffer.from(build.base64, 'base64'), await fs.readFile(path.join(savedEvidence, 'build.log')));
      assert.match(Buffer.from(build.base64, 'base64').toString(), /missingSyntheticProof/);
      const savedPartialProject = path.join(attempt.resultsPath, 'lean', 'evidence', savedPartial.id);
      assert.equal(
        await fs.readFile(path.join(savedPartialProject, 'Main.lean'), 'utf8'),
        header + theorem + failedProof + '\n'
      );

      await scripts('matches', 'sorry');
      assert.match(await run(3), /Lean verification failed[\s\S]*Forbidden Lean source mechanism: sorry/);

      for (const [fixtureMode, cause] of [
        ['collision', /colliding paths/],
        ['reserved evidence', /reserved evidence directory/],
      ] as const) {
        await scripts('matches', 'decide', true, 20, fixtureMode);
        const output = await run(3);
        assert.match(output, /Lean verification failed/);
        assert.match(output, cause);
        assert.doesNotMatch(output, /Checking proof attempt 1 with Lean/);
        const rejected = (await index.read())![0]!.verified!.at(-1)!;
        assert.equal(rejected.checker?.sourceAudit, 'forbidden');
        assert.equal(rejected.checker?.elapsedMs, null);
        assert.equal(rejected.checker?.build, null);
        assert.equal(rejected.proofExecutions.length, 1);
        const { executionId } = rejected.proofExecutions[0]!;
        const evidence = path.join(attempt.resultsPath, 'lean', 'evidence', rejected.id);
        const report = JSON.parse(
          await fs.readFile(path.join(evidence, 'evidence', 'phase-' + executionId + '.json'), 'utf8')
        );
        assert.equal(report.executionId, executionId);
        assert.equal(report.checked, undefined);
        assert.match(report.rejectedInventory.cause, cause);
        assert.equal(report.rejectedInventory.elapsedMs, null);
        const files = report.rejectedInventory.files as {
          relativePath: string;
          artifactPath: string;
          sha256: string;
        }[];
        assert.ok(
          files.every(({ artifactPath }) => /^evidence\/rounds\/Source_[0-9a-f]{64}\.lean$/u.test(artifactPath))
        );
        // #94: a rejected file keeps its bounded bytes as evidence, stored by content, never at its own path.
        const reserved = files.filter(({ relativePath }) => relativePath.startsWith('Evidence/'));
        if (fixtureMode === 'reserved evidence') {
          assert.deepEqual(
            reserved.map(({ relativePath }) => relativePath),
            ['Evidence/Statement.lean']
          );
          const kept = await fs.readFile(path.join(evidence, reserved[0]!.artifactPath));
          assert.equal(kept.toString(), 'module\n');
          assert.equal(verificationSha256(kept), reserved[0]!.sha256);
          await assert.rejects(fs.stat(path.join(evidence, 'Evidence', 'Statement.lean')), { code: 'ENOENT' });
        } else assert.deepEqual(reserved, []);
        const main = files.find(({ relativePath }) => relativePath === 'Main.lean')!;
        const bytes = await fs.readFile(path.join(evidence, main.artifactPath));
        assert.equal(verificationSha256(bytes), main.sha256);
        assert.equal(bytes.toString(), header + theorem + 'decide\n');
        await assert.rejects(fs.stat(path.join(evidence, 'Main.lean')), { code: 'ENOENT' });
      }

      await scripts('matches', 'decide', true, 20, 'missing listed source');
      assert.match(await run(), /Lean verification incomplete[\s\S]*available proof files are retained/);
      const partialInventory = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(partialInventory.checker, null);
      assert.equal(partialInventory.proofExecutions.length, 1);
      const partialProject = path.join(attempt.resultsPath, 'lean', 'evidence', partialInventory.id);
      assert.equal(await fs.readFile(path.join(partialProject, 'Main.lean'), 'utf8'), header + theorem + 'decide\n');
      assert.equal(await fs.readFile(path.join(partialProject, 'Verification.lean'), 'utf8'), restatement);
      await assert.rejects(fs.stat(path.join(partialProject, 'Missing.lean')), { code: 'ENOENT' });

      const localHelper = 'module\npublic theorem useful : True := trivial\n';
      const localModule = path.join(attempt.resultsPath, 'lean', 'tmp');
      await fs.mkdir(localModule);
      await fs.writeFile(path.join(localModule, 'Local.lean'), localHelper);
      // This check exercises a newly added statement-project helper and its own phase evidence.
      await scripts('matches', 'native_decide');
      await fs.writeFile(marker, 'after');
      assert.match(
        await client.run(['verify', attempt.attemptId, '--formalizer', 'openai'], {
          answers: [
            ['Verify which attempt?', '\r'],
            ['Use the statement approved in check', '\x1b[B\r'],
            ['Start Lean verification?', '\r'],
          ],
          code: 130,
          timeoutMs: 150000,
        }),
        /Cancelled/
      );
      await fs.unlink(marker);
      assert.equal((await fs.readFile(marker + '.observed', 'utf8')).trim().split('\n').length, 1);
      assert.equal(await f.collection('verification_checks').countDocuments(), 9);
      const proofCalls = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      const result = await run();
      assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, proofCalls);
      assert.match(result, /Model review · /);
      assert.match(result, /uses native_decide/);
      assert.match(result, /No independent certification/);
      assert.match(result, /Lean checks the formal proof/);
      const [row] = (await index.read())!;
      const checks = row!.verified!;
      assert.deepEqual(
        checks.map(({ status }) => status),
        // go-v2.57: the differing review's check is no longer stopped (incomplete) but failed by Lean.
        ['failed', 'failed', 'failed', 'incomplete', 'failed', 'failed', 'failed', 'incomplete', 'passed']
      );
      const passed = checks.at(-1)!;
      assert.equal(passed.proofExecutions.length, 1);
      assert.ok(passed.checker?.nativeDecideAxioms?.length);
      const evidence = path.join(attempt.resultsPath, 'lean', 'evidence', passed.id);
      const details = JSON.parse(await fs.readFile(path.join(evidence, 'verification-result.json'), 'utf8'));
      assert.deepEqual(details.statement, passed.statement);
      assert.deepEqual(details.checker, passed.checker);
      assert.deepEqual(details.review, passed.review);
      const manifest = JSON.parse(await fs.readFile(path.join(evidence, 'evidence/verification.json'), 'utf8'));
      assert.ok(matchesVerificationPins(manifest, passed.toolchain!.toolchainSha256));
      const provenanceFile = await fs.readFile(path.join(evidence, 'evidence/provenance.json'));
      const provenance = JSON.parse(provenanceFile.toString('utf8'));
      assert.equal(provenance.format, 'coldharvest-verification-provenance-v1');
      assert.equal(provenance.lanes.proof.profile.model.modelId, passed.proofExecutions[0]!.route.modelId);
      assert.ok(provenance.lanes.proof.profile.promptPolicy.sha256);
      assert.equal(passed.estimate, null);
      assert.ok(passed.checker?.elapsedMs != null && passed.checker.elapsedMs > 0);
      // #92 B5: the rebuilt results folder summarizes every check and keeps the passed statement and project.
      assert.match(result, /Summary: .*verify\.md/);
      const summary = await fs.readFile(path.join(attempt.resultsPath, 'verify.md'), 'utf8');
      assert.match(summary, /^# Lean verification/);
      assert.equal(summary.split('\n## ').length - 1, checks.length);
      assert.ok(summary.indexOf('## passed') < summary.indexOf('## incomplete'));
      assert.ok(summary.includes('Check ' + passed.id + '.'));
      assert.equal(
        await fs.readFile(path.join(attempt.resultsPath, 'verify', 'statement.lean'), 'utf8'),
        await fs.readFile(path.join(evidence, 'evidence/statement.lean'), 'utf8')
      );
      assert.ok((await fs.readdir(path.join(attempt.resultsPath, 'verify', 'project'))).length > 0);
      const publishedPhases = await Promise.all(
        [
          passed.statementExecution,
          passed.review,
          // go-v2.43 (VF2): the blind back-translation and its judge are published with their phase files.
          ...backTranslationReceipts(passed.backTranslation),
          ...passed.proofExecutions,
        ].map(async (receipt) => {
          assert.ok(receipt && receipt.elapsedMs != null && receipt.elapsedMs >= 0);
          const name = 'evidence/phase-' + receipt.executionId + '.json';
          const bytes = await fs.readFile(path.join(evidence, name));
          const record = JSON.parse(bytes.toString('utf8'));
          assert.deepEqual(Object.keys(record).sort(), [
            ...(record.phase === 'proof' ? ['checked'] : []),
            'executionId',
            'format',
            'output',
            'outputSchema',
            'phase',
            'system',
            'user',
          ]);
          assert.equal(record.executionId, receipt.executionId);
          assert.match(record.user, /Task input \(JSON\)/);
          assert.equal(
            manifest.files.find(({ relativePath }: { relativePath: string }) => relativePath === name).artifact.sha256,
            verificationSha256(bytes)
          );
          return record;
        })
      );
      assert.deepEqual(
        publishedPhases.map(({ phase, output }) => [phase, output.kind]),
        [
          ['statement', 'verify_statement'],
          ['review', 'verify_review'],
          ['backtranslate', 'verify_backtranslate'],
          ['backjudge', 'verify_backjudge'],
          ['proof', 'formalize'],
        ]
      );
      assert.equal(
        manifest.files.find(({ relativePath }: { relativePath: string }) => relativePath === 'evidence/provenance.json')
          .artifact.sha256,
        verificationSha256(provenanceFile)
      );
      assert.equal(
        manifest.files.find(({ relativePath }: { relativePath: string }) => relativePath === 'Main.lean').artifact
          .sha256,
        verificationSha256(await fs.readFile(path.join(evidence, 'Main.lean')))
      );
      assert.equal(await fs.readFile(path.join(evidence, 'tmp', 'Local.lean'), 'utf8'), localHelper);
      assert.ok(
        manifest.files.every(({ relativePath }: { relativePath: string }) => !relativePath.startsWith('.ch-tmp/'))
      );
      assert.equal(await f.collection('verification_checks').countDocuments(), 9);
      // CH-55532: the passed result is named, not offered again.
      assert.match(await run(), /is already Lean-checked \(passed \d{4}-\d{2}-\d{2}/);
      await fs.unlink(noveltyIndexFile(client.env));
      await client.run(['sync']);
      const [rebuilt] = (await index.read())!;
      assert.deepEqual(rebuilt!.verified, checks);
      assert.match(await fs.readFile(path.join(evidence, 'Main.lean'), 'utf8'), /native_decide/);
      await assert.rejects(fs.stat(client.env.CH_TEST_NETWORK_MARKER), { code: 'ENOENT' });
    },
    pricedVerificationFixture
  );
});

const publicationTestOptions = {
  timeout: 24 * 60_000,
  skip: installedLean ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to the pinned Lean fixture.',
};
test('installed publish reuses the passing Lean certificate before drafting', publicationTestOptions, (t) =>
  installedPublish(t, true)
);
test(
  'installed publish replays exact Lean evidence and synchronizes public repositories',
  publicationTestOptions,
  (t) => installedPublish(t, false)
);
async function installedPublish(t: TestContext, reuse: boolean) {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      // This case performs two real verifications and four replays with the pinned compiler. Give
      // each child time to finish on a shared host; the production runner still enforces its own limits.
      const leanCommandTimeout = 4 * 60_000;
      const original = packagedScenario();
      const roles = original.launchRoles as {
        compact_solve: { research: { result: { claimKind: string; claim: string; scope: { description: string } } } };
        scout: {
          research: {
            outcome: {
              candidates: { sources: { locator: string | null }[]; questionLocator: string; assumptions: string }[];
            };
          };
        };
      };
      roles.compact_solve.research.result.claimKind = 'refutation';
      roles.compact_solve.research.result.claim = 'The particular list does not have length 19.';
      roles.compact_solve.research.result.scope.description = roles.compact_solve.research.result.claim;
      // #157: the GO promotes the one seed inventory part, whose source context and locator are the question's.
      // A short title, so the verify picker's line (with its "Last check failed") fits the 80-column terminal.
      await addInventory(f, [1], 'Mathematics', (base) => ({
        title: 'List length',
        context: { text: 'The list is fixed.', truncated: false },
        // The paper the offline publication reader serves (test/helpers/installed-api.mts).
        sources: [{ source: 'synthetic-source', record: 'problems/1', url: 'https://example.com/synthetic' }],
        edition: { ...base.edition, locator: 'Section 5, Question 1' },
      }));
      await client.scenario(original);
      assert.match(await client.run(['go']), ended);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId && attempt.resultsPath);
      // The server reads where the question appears from the source link and its record, not the seed edition's
      // locator (server inventoryQuestionLocator).
      assert.equal(
        attempt.problem.sources.find(({ role }) => role === 'original')?.locator,
        'https://example.com/synthetic (record problems/1)'
      );
      assert.match(await client.run(['publish']), /Nothing to publish/);
      const route = packagedScenario();
      Object.assign(route.launchRoles as Record<string, unknown>, {
        publish: publicationPhase('publication-route-check', outputFixtures().publish),
      });
      await client.scenario(route);
      const publicationCheck = await client.run(['check', '--publish']);
      assert.match(publicationCheck, /Route check: 1 subscription route/);
      assert.match(publicationCheck, /gpt-6\.1-terra \(medium\): passed/);
      const toolchainRoot = await installRecordLean(client);

      const verification = packagedScenario();
      const statement =
        'module\nimport Mathlib.Data.Nat.Basic\nimport Mathlib.Data.List.Find\n/- An archived annotation\u0085continues inside this comment. -/\npublic theorem main : ¬ ((List.range 20).length = 19) := by ';
      const sources = [
        {
          write: 'Main.lean',
          writeText:
            statement +
            '\n  have size : (List.range 20).length = 20 := by native_decide\n  have different : (20 : Nat) ≠ 19 := by native_decide\n  exact fun h => different (size.symm.trans h)\n',
        },
        {
          write: 'Verification.lean',
          writeText:
            'module\nimport Main\ntheorem restatement : ¬ ((List.range 20).length = 19) := main\npublic theorem «?bound» : True := trivial\n',
        },
      ];
      Object.assign(verification.launchRoles as Record<string, unknown>, {
        verify_statement: publicationPhase('statement', {
          kind: 'verify_statement',
          declaration: 'main',
          relativePath: 'Main.lean',
          source: statement + 'sorry\n',
        }),
        verify_review: publicationPhase('review', {
          kind: 'verify_review',
          verdict: 'matches',
          note: 'The elaborated type matches.\n\nPublication result: Its length differs from nineteen.\nPublication hypotheses: The list is fixed. We consider the specified list.',
          ...syntheticFidelity(),
        }),
        formalize: {
          ...publicationPhase('proof', {
            kind: 'formalize',
            summary: 'Synthetic proof work.',
            files: sources.map(({ write }) => write),
          }),
          execCommands: sources,
          bashCommands: sources,
        },
      });
      await client.scenario(verification);
      const printed = await client.run(['verify', attempt.attemptId, '--yes'], { timeoutMs: leanCommandTimeout });
      assert.match(printed, /Model review · /);
      const firstPass = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(firstPass.status, 'passed');
      assert.ok(firstPass.statement);
      const readable = 'public theorem main : ¬ ((List.range 20).length = 19)';
      assert.ok(printed.includes(readable));
      assert.match(printed, /Full expanded Lean type/);
      const report = await fs.readFile(path.join(attempt.resultsPath, 'verify.md'), 'utf8');
      assert.ok(report.includes(readable));
      const expandedPath = 'verify/statements/' + firstPass.id + '.txt';
      assert.ok(report.includes('[Approved Lean type](' + expandedPath + ')'));
      assert.equal(
        await fs.readFile(path.join(attempt.resultsPath, expandedPath), 'utf8'),
        firstPass.statement.elaboratedType
      );

      const dispatches = async () => (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
      const providerCalls = await dispatches();
      // A passing Lean check with no earlier-work search: publish says what is missing and the one next step.
      assert.match(
        await client.run(['publish']),
        /CH-1 needs an earlier-work search\nLean: Passed\nNovelty: No check on record for this result\n[\s\S]*Next: ch novelty CH-1\n/
      );
      assert.equal(await dispatches(), providerCalls);

      const receipt = account.receipt!;
      const started = await finishedNoveltyCheck(f, account, attempt.attemptId, attempt.eligibleResultId);
      await client.run(['sync']);
      const novelty = (await index.read())![0]!.noveltyCheck.at(-1)!;
      assert.equal(novelty.id, started.id);

      const skipPoser: [string, string] = ['Who posed this problem?', '\r'];
      if (reuse) {
        const fixture = await installedPublicationFixtures(path.join(f.scratch, 'native'));
        Object.assign(client.env, {
          CH_TEST_PUBLICATION_PAPER: fixture.paper,
          CH_TEST_PUBLICATION_GITHUB: fixture.repositories,
        });
        const author = packagedScenario();
        Object.assign(author.launchRoles as Record<string, unknown>, {
          verify_review: publicationPhase('publication-readme-review', {
            kind: 'verify_review',
            verdict: 'matches',
            note: 'The manuscript agrees with the approved finite claim.',
            scopeReview: null,
          }),
          publish: publicationPhase(
            'receipt-reuse',
            installedPublicationOutput(firstPass, novelty.checkedAt, '#!/bin/sh\nexit 0\n'),
            4000
          ),
        });
        await client.scenario(author);
        const before = performance.now();
        let elapsed = Infinity;
        const output = await client.run(['publish'], {
          code: 130,
          answers: [
            ['Choose an attempt to publish', '\r'],
            ['Choose the publication author', '\r'],
            skipPoser,
            ['Draft the documents and review the README', '\x1b[D\r'],
            ['Name the private GitHub repository', '\x1b'],
          ],
          during: async (child) => {
            let screen = '';
            child.stdout!.on('data', (bytes: Buffer) => {
              screen += bytes.toString();
              if (elapsed === Infinity && screen.includes('Writing publication documents'))
                elapsed = performance.now() - before;
            });
          },
        });
        assert.match(output, /Reusing the passing Lean check from/);
        assert.doesNotMatch(output, /Running the full Lean check|Rebuilding to compare/);
        assert.ok(elapsed < 60_000, 'time to drafting: ' + elapsed + 'ms');
        t.diagnostic('Time from installed publish to drafting: ' + Math.round(elapsed) + ' ms');
        return;
      }
      // Use the same append-only start/finish path as the server's pass-then-failure regression.
      const recordStoppedCheck = async (status: 'failed' | 'incomplete') => {
        const draft = await f.service.call(
          'startVerificationCheck',
          {},
          {
            ...launchMutation(randomUUID()),
            attemptId: attempt.attemptId,
            resultRevisionId: attempt.eligibleResultId!,
            routes: account.settings.preferences.providers,
          },
          receipt,
          f.signal
        );
        const { provider, mode, modelId, effort } = draft.lanes.proof.profile.model;
        await f.service.call(
          'finishVerificationCheck',
          { checkId: draft.id },
          {
            ...launchMutation(randomUUID()),
            status,
            cause: 'Synthetic later verification ended ' + status + '.',
            formalizer: { provider, mode, modelId, effort },
            estimate: null,
            statement: null,
            review: null,
            toolchain: null,
            manifest: null,
            statementExecution: null,
            proofExecutions: [],
            checker: null,
            capMicrousd: verifyDefaultCapMicrousd,
            spendMicrousd: 0,
            elapsedMs: 1,
          },
          receipt,
          f.signal
        );
        await client.run(['sync']);
        const calls = await dispatches();
        assert.match(await client.run(['publish']), /Nothing to publish/);
        assert.equal(await dispatches(), calls);
        return draft.id;
      };
      const failed = await recordStoppedCheck('failed');
      const retry = await client.run(['verify', '--formalizer', 'openai'], {
        answers: [
          ['Verify which attempt?', '\r'],
          ['Start Lean verification?', '\x1b[B\r'],
        ],
      });
      assert.match(retry, /Last check failed/);
      assert.match(retry, /Verification skipped/);
      const incomplete = await recordStoppedCheck('incomplete');
      assert.match(
        await client.run(['verify', attempt.attemptId, '--yes'], { timeoutMs: leanCommandTimeout }),
        /Model review · /
      );
      const checks = (await index.read())![0]!.verified!;
      const passed = checks.at(-1)!;
      assert.deepEqual(
        checks.map(({ id, status, resultRevisionId }) => [id, status, resultRevisionId]),
        [
          [firstPass.id, 'passed', attempt.eligibleResultId],
          [failed, 'failed', attempt.eligibleResultId],
          [incomplete, 'incomplete', attempt.eligibleResultId],
          [passed.id, 'passed', attempt.eligibleResultId],
        ]
      );

      const bin = path.join(f.scratch, 'native');
      const fixture = await installedPublicationFixtures(bin);
      Object.assign(client.env, {
        CH_TEST_PUBLICATION_PAPER: fixture.paper,
        CH_TEST_PUBLICATION_GITHUB: fixture.repositories,
      });
      const scenario = async (script: string, slug = 'proof-a') => {
        const plan = packagedScenario();
        const output = {
          ...installedPublicationOutput(
            passed,
            novelty.checkedAt,
            script,
            'The length of the specified list differs from nineteen.'
          ),
          slug,
        };
        Object.assign(plan.launchRoles as Record<string, unknown>, {
          verify_review: publicationPhase('publication-readme-review', {
            kind: 'verify_review',
            verdict: 'matches',
            note: 'The manuscript agrees with the approved finite claim.',
            scopeReview: null,
          }),
          publish: publicationPhase('publication-fixture-result', output, 4000),
        });
        await client.scenario(plan);
      };
      const answers: [string, string][] = [
        ['Choose an attempt to publish', '\r'],
        skipPoser,
        ['Draft the documents and review the README', '\x1b[D\r'],
        ['Name the private GitHub repository', '\r'],
      ];
      // #143: publish checks its author route after consent and before preparing the proof. These runs count
      // paid publication dispatches, so each starts with a fresh recorded pass of that route, as a passing check
      // moments earlier leaves; the check itself is covered by test/publish-provider-error.test.mts.
      const routePassFile = path.join(
        path.dirname(launchJournalRoot(client.env)),
        'publication',
        account.accountId,
        'author-route-checks',
        'last-pass.json'
      );
      const runPublication = client.run;
      client.run = async (args, options) => {
        if (args[0] === 'publish' && args[1] !== 'draft') {
          await fs.mkdir(path.dirname(routePassFile), { recursive: true, mode: 0o700 });
          await new PublicationRouteCheckStore(routePassFile).passed(
            { provider: 'openai', modelId: 'gpt-6.1-terra', effort: 'medium', mode: 'subscription' },
            new Date()
          );
        }
        return runPublication(args, options);
      };
      const beforePaidPublication = (await client.audits()).filter(({ role }) => role === 'publish').length;
      await client.scenario({ ...packagedScenario(), mode: 'signed_out' });
      const unavailable = await client.run(['publish', '--formalizer', 'openai'], { code: 1, answers: [answers[0]!] });
      assert.match(unavailable, /sign in with your subscription/i);
      assert.doesNotMatch(unavailable, /Draft the documents and review the README|Install the pinned Lean/);
      await client.scenario(packagedScenario());
      const verificationRoot = path.join(
        path.dirname(launchJournalRoot(client.env)),
        'verification',
        account.accountId
      );
      const knownCheckpoints = await Promise.all(
        (await fs.readdir(verificationRoot)).map(async (name) => {
          const directory = path.join(verificationRoot, name);
          const published = await fs.readFile(path.join(directory, 'published.json'), 'utf8').catch(() => '{}');
          return JSON.parse(published).id === passed.id ? directory : null;
        })
      );
      const known = knownCheckpoints.find((directory) => directory !== null);
      assert.ok(known);
      // Exercise the full fallback and its package replay when the local comparison receipt is unavailable.
      await fs.rename(
        path.join(known, 'proof-' + passed.proofExecutions.length, 'checked.json'),
        path.join(known, 'checked.unavailable')
      );
      const inheritedDirectory = path.join(verificationRoot, 'verify-inherited-fixture');
      await fs.mkdir(inheritedDirectory, { mode: 0o700 });
      try {
        const approval = JSON.parse(await fs.readFile(path.join(known, 'approval.json'), 'utf8'));
        const adoptedPath = 'Verification.lean';
        const adoptedBytes = await fs.readFile(path.join(passed.leanPath!, 'evidence', passed.id, adoptedPath));
        const repository = 'https://github.com/fixture/retained-source';
        const commit = 'a'.repeat(40);
        approval.frozen.relativePath = adoptedPath;
        approval.statement = {
          ...approval.statement,
          relativePath: adoptedPath,
          source: {
            ...approval.statement.source,
            sha256: verificationSha256(adoptedBytes),
            byteLength: adoptedBytes.length,
          },
          origin: {
            kind: 'existing',
            noveltyCheckId: novelty.id,
            lead: {
              repository,
              commit,
              url: repository + '/blob/' + commit + '/' + adoptedPath,
              file: adoptedPath,
              declaration: approval.statement.declaration,
              matchesTarget: 'exact',
              kind: 'statement',
              leanVersion: null,
              mathlibVersion: null,
            },
          },
        };
        await fs.writeFile(
          path.join(inheritedDirectory, 'start.json'),
          await fs.readFile(path.join(known, 'start.json')),
          {
            mode: 0o600,
          }
        );
        await fs.writeFile(path.join(inheritedDirectory, 'approval.json'), JSON.stringify(approval), { mode: 0o600 });
        assert.match(
          await client.run(['publish', '--formalizer', 'openai'], { code: 1, answers: [answers[0]!] }),
          /adopted external Lean source without recorded\s*(?:│\s*)?redistribution permission/
        );
        assert.equal((await client.audits()).filter(({ role }) => role === 'publish').length, beforePaidPublication);
      } finally {
        await fs.rm(inheritedDirectory, { recursive: true, force: true });
      }
      const fixtureLink = path.dirname(toolchainRoot);
      const parkedToolchain = fixtureLink + '.unavailable';
      await fs.rename(fixtureLink, parkedToolchain);
      try {
        assert.match(
          await client.run(['publish', '--formalizer', 'openai'], {
            code: 1,
            answers: [...answers.slice(0, 3), ['Install the pinned Lean and Mathlib toolchain for publication?', '\r']],
          }),
          /The passed check needs its exact installed Lean and Mathlib pins/
        );
        assert.equal((await client.audits()).filter(({ role }) => role === 'publish').length, beforePaidPublication);
      } finally {
        await fs.rename(parkedToolchain, fixtureLink);
      }
      assert.match(
        await client.run(['publish', '--formalizer', 'openai'], {
          answers: [answers[0]!, skipPoser, [answers[2]![0], '\r']],
        }),
        /Publication skipped/
      );
      assert.equal((await client.audits()).filter(({ role }) => role === 'publish').length, beforePaidPublication);
      const publicationRoot = path.join(path.dirname(launchJournalRoot(client.env)), 'publication', account.accountId);
      // A private build failure before export must persist its own diagnostics without charging for a draft.
      const buildEnvironment: NodeJS.ProcessEnv = client.env;
      const fixtureMount = process.env.COLDHARVEST_TEST_PUBLICATION_BUILD_TMPFS;
      const publisherMount = fixtureMount ?? buildEnvironment.PUBLICATION_BUILD_TMPFS;
      buildEnvironment.PUBLICATION_BUILD_TMPFS = f.scratch;
      try {
        const failure = await client.run(['publish', '--formalizer', 'openai'], {
          code: 1,
          answers: answers.slice(0, 3),
          timeoutMs: leanCommandTimeout,
        });
        assert.match(failure, /Publication replay log:/);
        assert.match(failure, /Clean-copy publication verification failed/);
        const errors = (await fs.readdir(publicationRoot)).filter((name) => name.startsWith('replay-diagnostics-'));
        assert.equal(errors.length, 1);
        const log = JSON.parse(await fs.readFile(path.join(publicationRoot, errors[0]!, 'replay.json'), 'utf8'));
        assert.equal(log.independent.proofExport, null);
        assert.match(log.independent.buildLog, /Provide a dedicated private publication tmpfs/);
        assert.equal((await client.audits()).filter(({ role }) => role === 'publish').length, beforePaidPublication);
      } finally {
        if (publisherMount) buildEnvironment.PUBLICATION_BUILD_TMPFS = publisherMount;
        else delete buildEnvironment.PUBLICATION_BUILD_TMPFS;
      }
      // Both the fresh draft and the saved draft must ignore model-provided executable placeholders.
      const script = '#!/bin/sh\nexit 1\n';
      await scenario(script);
      const savedPrompt = 'Use saved publication documents';
      const cancelName: [string, string] = [answers[3]![0], '\x1b'];
      const draft = await client.run(['publish', '--formalizer', 'openai'], {
        code: 130,
        answers: [...answers.slice(0, 3), cancelName],
        timeoutMs: leanCommandTimeout,
      });
      assert.match(draft, /Checking publication package/);
      assert.deepEqual(JSON.parse(await fs.readFile(fixture.repositories, 'utf8')), {});
      const afterDraft = await dispatches();
      await client.scenario({ ...packagedScenario(), mode: 'signed_out' });
      const saved = await client.run(['publish', '--formalizer', 'openai'], {
        code: 130,
        answers: [answers[0]!, skipPoser, [savedPrompt, '\x1b[D\r'], cancelName],
        timeoutMs: leanCommandTimeout,
      });
      assert.match(saved, /Name the private GitHub repository/);
      assert.equal(await dispatches(), afterDraft);
      await scenario(script);
      answers.splice(2, 0, [savedPrompt, '\r']);
      const remoteEnv: NodeJS.ProcessEnv = client.env;
      remoteEnv.CH_TEST_PUBLICATION_TOPICS_FAIL = '1';
      const published = await client.run(['publish', '--formalizer', 'openai'], {
        code: 4,
        answers,
        timeoutMs: leanCommandTimeout,
      });
      delete remoteEnv.CH_TEST_PUBLICATION_TOPICS_FAIL;
      assert.match(published, /GitHub topics are pending/);
      const repositories = async (): Promise<
        Record<string, { id: number; private: boolean; description: string; topics: string[] }>
      > => JSON.parse(await fs.readFile(fixture.repositories, 'utf8'));
      const created = await repositories();
      const repoKey = 'publication-fixture/proof-a';
      assert.deepEqual(Object.keys(created), [repoKey]);
      const firstRepo = created[repoKey]!;
      assert.equal(firstRepo.private, true);
      assert.equal(firstRepo.id, 901);
      assert.equal(firstRepo.topics.length, 0);
      assert.match(firstRepo.description, /Lean-checked/);
      assert.doesNotMatch(firstRepo.description, /length of the specified list differs/);
      assert.match(firstRepo.description, /Partial answer/);
      assert.match(firstRepo.description, /native Lean evaluation/);
      const afterPush = await dispatches();
      assert.match(
        published,
        /Pushed to a private GitHub repository[\s\S]*https:\/\/github\.com\/publication-fixture\/proof-a/
      );
      assert.match(
        published.replace(/\s+/gu, ' '),
        /Checking publication package.*Name the private GitHub repository.*Creating private repository/
      );
      assert.match(published, /Email draft saved/);
      assert.doesNotMatch(published, /Gmail:|Mailto:|^Subject:/m);
      const draftDirectory = path.join(publicationRoot, 'drafts');
      const [draftName] = await fs.readdir(draftDirectory);
      const savedEmail = await fs.readFile(path.join(draftDirectory, draftName!), 'utf8');
      assert.match(savedEmail, /author@example\.com/);
      assert.doesNotMatch(savedEmail, /Its length differs from nineteen/);
      assert.doesNotMatch(savedEmail, /elaborated type matches/);
      assert.match(await client.run(['publish', 'draft', attempt.attemptId]), /Existing email draft/);
      const journalRoot = path.join(publicationRoot, 'recovery');
      const journal = (await fs.readdir(journalRoot)).find((name) => name.startsWith('publication-git-'))!;
      const intentFile = path.join(journalRoot, journal, 'publication-intent.json');
      const savedIntent = await fs.readFile(intentFile);
      await fs.unlink(intentFile);
      try {
        assert.match(await client.run(['publish', 'draft', attempt.attemptId]), /Existing email draft/);
      } finally {
        await fs.writeFile(intentFile, savedIntent, { mode: 0o600 });
      }
      assert.deepEqual(await fs.readdir(draftDirectory), [draftName]);
      // With the backend unavailable, reopen an index-only receipt from the older CLI.
      // Restore this disposable fixture before exercising normal sync.
      const indexPath = noveltyIndexFile(client.env);
      const originalIndex = await fs.readFile(indexPath);
      const legacy = (await index.read())![0]!;
      const originalPublication = legacy.published!.at(-1)!;
      const oldCheck = legacy.verified!.find(({ id }) => id === originalPublication.verifyCheckId)!;
      // The review attests the claim and the original question's assumptions exactly as the server promoted them.
      oldCheck.review!.note = roles.compact_solve.research.result.claim + ' ' + legacy.problem.assumptions;
      const legacyType = 'List.filter ' + '(Fin n → Prop) '.repeat(250);
      legacy.published!.push({
        ...originalPublication,
        githubRepositoryId: 999,
        email: {
          to: [{ name: 'Paper Author', email: null }],
          subject: 'Partial result (refutation): ' + legacyType,
          body: [
            'Hi Paper Author,',
            'Lean 4 checked a proof of this exact statement:',
            legacyType,
            'The reviewed result states the refutation as follows:',
            legacy.noveltyCheck.at(-1)!.input.claim.statement,
            'Scope of the checked result — ' + legacy.noveltyCheck.at(-1)!.input.claim.scope.description,
            'Original question assumptions — ' + legacy.problem.assumptions,
            'Outside the checked scope — The solver has not formally verified this.',
            'Repository: ' +
              originalPublication.repo +
              '\nOriginal question (https://example.com/synthetic (record problems/1)): https://example.com/synthetic',
            'The search on ' +
              novelty.checkedAt.slice(0, 10) +
              (novelty.verdict === 'inconclusive'
                ? ' was inconclusive.'
                : ' found no earlier result for this checked claim within its coverage.') +
              ' The search provides no basis for a novelty claim.',
          ].join('\n\n'),
        },
      });
      const backend = remoteEnv.CH_TEST_BACKEND_PORT!;
      try {
        await fs.writeFile(indexPath, JSON.stringify(legacy) + '\n');
        delete remoteEnv.CH_TEST_BACKEND_PORT;
        const unlock = await acquirePathLock(runIndexRoot(indexPath), indexPath);
        try {
          const busy = await client.run(['publish', 'draft', attempt.attemptId], { code: 3 });
          assert.match(busy, /Another command is updating the run index/);
        } finally {
          await unlock();
        }
        await fs.writeFile(indexPath, JSON.stringify({ ...legacy, verified: [] }) + '\n');
        const missing = await client.run(['publish', 'draft', attempt.attemptId], { code: 3 });
        assert.match(missing, /Run coldharvest sync/);
        await fs.writeFile(indexPath, JSON.stringify(legacy) + '\n');
        const offline = await client.run(['publish', 'draft', attempt.attemptId]);
        assert.match(offline, /Email draft saved/);
        assert.match(offline, /Add verified email addresses for 1 recipient before sending\./);
        assert.doesNotMatch(offline, /List.filter|mailto:|^Subject:/im);
        const oldName = (await fs.readdir(draftDirectory)).find((name) => name.startsWith('999-'));
        assert.ok(oldName);
        const recovered = await fs.readFile(path.join(draftDirectory, oldName), 'utf8');
        assert.match(recovered, /particular list does not have length 19/);
        assert.match(
          recovered,
          /Original question \(https:\/\/example\.com\/synthetic \(record problems\/1\)\): https:\/\/example\.com\/synthetic/
        );
        assert.doesNotMatch(recovered, /List.filter|has not formally verified|mailto:|add verified email addresses/i);
      } finally {
        remoteEnv.CH_TEST_BACKEND_PORT = backend;
        await fs.writeFile(indexPath, originalIndex);
      }
      // Recovery must return the participant's editable file even while GitHub cannot
      // finish the topics. A capacity conflict requires changing the remote state.
      const editedPath = path.join(draftDirectory, draftName!);
      const editedEmail = savedEmail + '\nA personal closing.\n';
      await fs.writeFile(editedPath, editedEmail);
      const emptyTopics = await client.run(['publish', '--formalizer', 'openai'], { code: 3 });
      assert.match(emptyTopics, /Add the missing topics in GitHub/);
      assert.deepEqual((await repositories())[repoKey]!.topics, []);
      const retainedTopics = Array.from({ length: 20 }, (_, i) => 'retained-' + i);
      firstRepo.topics = retainedTopics;
      await fs.writeFile(fixture.repositories, JSON.stringify(created));
      await fs.chmod(editedPath, 0o644);
      try {
        assert.match(await client.run(['publish', '--formalizer', 'openai'], { code: 3 }), /must be a private file/);
      } finally {
        await fs.chmod(editedPath, 0o600);
      }
      const pendingTopics = await client.run(['publish', '--formalizer', 'openai'], { code: 3 });
      assert.match(pendingTopics, /Existing edited email draft/);
      assert.match(pendingTopics, /Remove optional topics/);
      assert.deepEqual((await repositories())[repoKey]!.topics, retainedTopics);
      assert.equal(await fs.readFile(editedPath, 'utf8'), editedEmail);
      firstRepo.topics = ['author-added'];
      await fs.writeFile(fixture.repositories, JSON.stringify(created));
      const missingTopics = await client.run(['publish', '--formalizer', 'openai'], { code: 3 });
      assert.match(missingTopics, /Add the missing topics in GitHub/);
      assert.deepEqual((await repositories())[repoKey]!.topics, ['author-added']);
      const proposed = /Add the missing topics in GitHub for [^\s]+: ([a-z0-9, -]+)\. Run/u.exec(missingTopics);
      assert.ok(proposed);
      firstRepo.topics.push(...proposed[1]!.split(', '));
      await fs.writeFile(fixture.repositories, JSON.stringify(created));
      const metadataRetry = await client.run(['publish', '--formalizer', 'openai']);
      assert.match(
        metadataRetry,
        /Every checked result here was published before:\n- CH-1 \(attempt [0-9a-f-]+\) · .* · ch publish /
      );
      const repaired = await repositories();
      assert.deepEqual(Object.keys(repaired), [repoKey]);
      assert.equal(repaired[repoKey]!.id, firstRepo.id);
      assert.equal(repaired[repoKey]!.description, firstRepo.description);
      for (const topic of ['lean4', 'mathlib', 'formal-proof', 'author-added'])
        assert.ok(repaired[repoKey]!.topics.includes(topic), topic);
      assert.deepEqual((await index.read())![0]!.published, [originalPublication]);
      assert.equal(await dispatches(), afterPush);
      await scenario(script, 'proof-b');
      // Both the recent passing package and the earlier replay failure are still on disk.
      // Decline each saved draft before consenting to author the second publication.
      const second = await client.run(['publish', '--all', '--formalizer', 'openai'], {
        answers: [
          answers[0]!,
          skipPoser,
          ['draft 1, newest first', '\r'],
          ['draft 2, newest first', '\r'],
          ...answers.slice(3),
        ],
        timeoutMs: leanCommandTimeout,
      });
      assert.match(second, /draft 2, newest first/);
      assert.match(second, /publication-fixture\/proof-b/);
      for (const slug of ['proof-a', 'proof-b']) {
        const git = spawnSync(
          '/usr/bin/git',
          ['--git-dir=' + path.join(bin, slug + '.git'), 'rev-list', '--count', 'main'],
          {
            encoding: 'utf8',
          }
        );
        assert.equal(git.status, 0, git.stderr);
        assert.equal(git.stdout.trim(), '1');
      }

      const verifiedDirectory = path.join(passed.leanPath!, 'evidence', passed.id);
      const fullManifestBytes = await fs.readFile(path.join(verifiedDirectory, 'evidence/verification.json'));
      const fullManifest = JSON.parse(fullManifestBytes.toString('utf8'));
      assert.ok(
        fullManifest.files.some(({ relativePath }: { relativePath: string }) =>
          relativePath.startsWith('evidence/rounds/')
        )
      );
      const publishedFile = (name: string) => {
        const git = spawnSync('/usr/bin/git', ['--git-dir=' + path.join(bin, 'proof-a.git'), 'show', 'main:' + name], {
          env: gitEnvironment(process.env),
        });
        assert.equal(git.status, 0, String(git.stderr));
        return git.stdout;
      };
      const publicationReceipt = JSON.parse(publishedFile('evidence/verification.json').toString('utf8'));
      assert.equal(publicationReceipt.format, 'coldharvest-publication-verification-v1');
      assert.equal(publicationReceipt.checkId, passed.id);
      assert.equal(publicationReceipt.checker.nativeDecideAxioms.length, 2);
      assert.equal(
        publicationReceipt.checkerSource.sha256,
        verificationSha256(await fs.readFile(path.join(verifiedDirectory, 'evidence/checker.lean')))
      );
      assert.equal(publicationReceipt.originalManifest.sha256, verificationSha256(fullManifestBytes));
      assert.equal(
        publicationReceipt.originalProvenance.sha256,
        verificationSha256(await fs.readFile(path.join(verifiedDirectory, 'evidence/provenance.json')))
      );
      assert.match(publicationReceipt.typeRepresentationSha256, /^[a-f0-9]{64}$/);
      assert.equal(publicationReceipt.typeRepresentationFormat, 'expr-table-v1');
      assert.equal(publicationReceipt.typeRenderingFormat, 'qualified-v1');
      assert.equal(publicationReceipt.statement.typeSha256, passed.statement!.typeSha256);
      assert.ok(publicationReceipt.files.length < fullManifest.files.length);
      for (const { relativePath, artifact } of publicationReceipt.files) {
        assert.doesNotMatch(relativePath, /^evidence\/(?:rounds\/|phase-)/);
        assert.equal(verificationSha256(publishedFile(relativePath)), artifact.sha256, relativePath);
      }
      const archiveNames = spawnSync(
        '/usr/bin/git',
        ['--git-dir=' + path.join(bin, 'proof-a.git'), 'ls-tree', '-r', '--name-only', 'main'],
        { encoding: 'utf8', env: gitEnvironment(process.env) }
      );
      assert.equal(archiveNames.status, 0, archiveNames.stderr);
      assert.doesNotMatch(
        archiveNames.stdout,
        /^(?:original\/|evidence\/(?:rounds\/|phase-|statement\.lean$|checker\.lean$|provenance\.json$))/m
      );

      const expectedPaths = new Set([
        ...publicationDocuments,
        ...publicationReceipt.files.map((file: { relativePath: string }) => file.relativePath),
        'evidence/verification.json',
        '.gitattributes',
        // #51: the checked type, expanded, beside the source it was read from.
        'evidence/checked-type.txt',
        'scripts/replay-lean.sh',
        'scripts/export-root.lean',
        'evidence/proof-export.json',
        'scripts/tree-digest.py',
        'SOURCE_SHA256SUMS',
        'PACKAGE_SHA256SUMS',
        // #179: the novelty search's own notes.
        'evidence/novelty.txt',
      ]);
      assert.deepEqual(new Set(archiveNames.stdout.trimEnd().split('\n')), expectedPaths);
      const certificatePath = 'evidence/proof-export.json';
      const certificate = JSON.parse(publishedFile(certificatePath).toString('utf8'));
      assert.equal(certificate.format, 'coldharvest-proof-export-v1');
      assert.equal(certificate.receiptSha256, verificationSha256(publishedFile('evidence/verification.json')));
      assert.match(certificate.exportSha256, /^[a-f0-9]{64}$/);
      for (const name of expectedPaths) {
        assert.notEqual(verificationSha256(publishedFile(name)), publicationReceipt.checkerSource.sha256, name);
      }
      const readme = publishedFile('README.md').toString();
      assert.ok(readme.includes('> [Lean-checked](#coldharvest-what-lean-checks)'));
      assert.match(readme, /### What Lean checks/);
      assert.doesNotMatch(readme, /Its length differs from nineteen/);
      assert.doesNotMatch(readme, /The particular list does not have length 19/);
      const provenance = publishedFile('PROVENANCE.md').toString();
      assert.match(provenance, /Original question/);
      assert.match(provenance, /## Historical solve record\s+The particular list does not have length 19/);
      const repo = path.join(f.scratch, 'reader-clone');
      const clone = spawnSync(
        '/usr/bin/git',
        ['clone', '--quiet', '--branch', 'main', path.join(bin, 'proof-a.git'), repo],
        { encoding: 'utf8', env: gitEnvironment(process.env) }
      );
      assert.equal(clone.status, 0, clone.stderr);
      // #49 links the shared Lean fixture into this client's state. A reader records the real installation directory,
      // and the runtime receipt refuses a path that resolves elsewhere.
      const installed = await fs.realpath(
        path.join(toolchainRoot, (await fs.readdir(toolchainRoot)).find((name) => name.startsWith('lean-'))!)
      );
      // Reuse the isolated installation's genuine artifact bytes. Public network acquisition
      // is exercised separately with fixture transport. Each reader verifies both receipts.
      const state = path.join(repo, '.lake');
      await fs.mkdir(state);
      const distribution = path.join(installed, verificationLeanPin.directory);
      const packages = path.join(installed, 'cache-project/.lake/packages');
      await fs.symlink(packages, path.join(state, 'packages'));
      for (const [kind, directory, receipt] of [
        ['--lean', distribution, 'publication-runtime.sha256'],
        ['--packages', packages, 'publication-dependencies.sha256'],
      ] as const) {
        const measurement = spawnSync('/usr/bin/python3', ['-I', 'scripts/tree-digest.py', kind, directory], {
          cwd: repo,
          encoding: 'utf8',
          timeout: leanCommandTimeout,
        });
        assert.equal(measurement.status, 0, measurement.stderr);
        await fs.writeFile(path.join(state, receipt), measurement.stdout + (kind === '--lean' ? directory + '\n' : ''));
      }
      const runReader = () =>
        spawnSync('./scripts/replay-lean.sh', [], {
          cwd: repo,
          encoding: 'utf8',
          timeout: leanCommandTimeout,
          env: {
            HOME: f.scratch,
            ...(fixtureMount ? { PUBLICATION_BUILD_TMPFS: fixtureMount } : {}),
            PATH: path.join(installed, verificationLeanPin.directory, 'bin') + ':/usr/bin:/bin',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_ALLOW_PROTOCOL: 'file',
            GIT_TERMINAL_PROMPT: '0',
          },
        });
      const replay = runReader();
      assert.equal(replay.status, 0, [replay.error, replay.stdout, replay.stderr].join('\n'));
      // Updating a content manifest after an ordinary source edit does not update the historical verification receipt.
      const changedEntry = 'Verification.lean';
      const changed = Buffer.concat([publishedFile(changedEntry), Buffer.from('\n-- reader edit\n')]);
      await fs.writeFile(path.join(repo, changedEntry), changed);
      for (const name of ['SOURCE_SHA256SUMS', 'PACKAGE_SHA256SUMS']) {
        const manifestPath = path.join(repo, name);
        let lines = (await fs.readFile(manifestPath, 'utf8')).split('\n');
        for (const entry of name === 'PACKAGE_SHA256SUMS' ? [changedEntry, 'SOURCE_SHA256SUMS'] : [changedEntry]) {
          const hash = verificationSha256(await fs.readFile(path.join(repo, entry)));
          lines = lines.map((line) => (line.slice(66) === entry ? hash + '  ' + entry : line));
        }
        await fs.writeFile(manifestPath, lines.join('\n'));
      }
      const amended = spawnSync('/usr/bin/python3', ['-I', 'scripts/check-package.py'], {
        cwd: repo,
        env: gitEnvironment(process.env),
        encoding: 'utf8',
      });
      assert.notEqual(amended.status, 0);
      assert.match(amended.stderr, /manifest differs from the checked-out commit/);
      function commitEditedFiles(files: string[]) {
        const result = spawnSync(
          'git',
          [
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.test',
            'commit',
            '-qm',
            'Record edited fixture',
            '--',
            ...files,
          ],
          { cwd: repo, env: gitEnvironment(process.env), encoding: 'utf8' }
        );
        assert.equal(result.status, 0, result.stderr);
      }
      commitEditedFiles([changedEntry, 'SOURCE_SHA256SUMS', 'PACKAGE_SHA256SUMS']);
      const stale = runReader();
      assert.notEqual(stale.status, 0);
      assert.match(stale.stderr, /File differs from the passing receipt/);
      await fs.writeFile(path.join(repo, changedEntry), publishedFile(changedEntry));
      await fs.writeFile(path.join(repo, 'SOURCE_SHA256SUMS'), publishedFile('SOURCE_SHA256SUMS'));
      const receiptPath = 'evidence/verification.json';
      const differentStatement = {
        ...publicationReceipt,
        statement: { ...publicationReceipt.statement, elaboratedType: 'True' },
      };
      const receiptBytes = Buffer.from(JSON.stringify(differentStatement) + '\n');
      await fs.writeFile(path.join(repo, receiptPath), receiptBytes);
      const revisedManifest = publishedFile('PACKAGE_SHA256SUMS')
        .toString('utf8')
        .split('\n')
        .map((line) => (line.slice(66) === receiptPath ? verificationSha256(receiptBytes) + '  ' + receiptPath : line))
        .join('\n');
      await fs.writeFile(path.join(repo, 'PACKAGE_SHA256SUMS'), revisedManifest);
      commitEditedFiles([changedEntry, 'SOURCE_SHA256SUMS', 'PACKAGE_SHA256SUMS', receiptPath]);
      const inconsistent = runReader();
      assert.notEqual(inconsistent.status, 0);
      assert.match(inconsistent.stderr, /theorem displayed in the receipt differs/);
      await fs.writeFile(path.join(repo, receiptPath), publishedFile(receiptPath));
      const wrongExport = Buffer.from(JSON.stringify({ ...certificate, exportSha256: '0'.repeat(64) }) + '\n');
      await fs.writeFile(path.join(repo, certificatePath), wrongExport);
      const wrongManifest = publishedFile('PACKAGE_SHA256SUMS')
        .toString('utf8')
        .split('\n')
        .map((line) =>
          line.slice(66) === certificatePath ? verificationSha256(wrongExport) + '  ' + certificatePath : line
        )
        .join('\n');
      await fs.writeFile(path.join(repo, 'PACKAGE_SHA256SUMS'), wrongManifest);
      commitEditedFiles([receiptPath, certificatePath, 'PACKAGE_SHA256SUMS']);
      const wrong = runReader();
      assert.notEqual(wrong.status, 0);
      assert.match(wrong.stderr, /rebuilt Lean proof export differs/);

      const previous = (await index.read())![0]!.published!;
      assert.ok(previous[0]!.email);
      assert.match(previous[0]!.email.body, /addresses only part of the original question/);
      assert.doesNotMatch(previous[0]!.email.body, /^Original question assumptions — /m);
      assert.doesNotMatch(previous[0]!.email.body, /record problems\/1/);
      assert.match(previous[0]!.email.subject, /^Lean-checked result: /);
      assert.match(previous[0]!.email.body, /^Repository: /m);
      assert.ok(savedEmail.includes(previous[0]!.email.body));
      assert.doesNotMatch(savedEmail, /Gmail:|Mailto:|Compose links|give the authors access/);
      assert.deepEqual(
        previous.map(({ githubRepositoryId }) => githubRepositoryId),
        [901, 902]
      );
      assert.equal(await f.collection('attempt_publications').countDocuments(), 0);
      const originalFetch = globalThis.fetch;
      const lookup = t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
        const address = url instanceof Request ? url.url : String(url);
        if (new URL(address).origin === 'http://127.0.0.1:' + f.port) return originalFetch(url, init);
        assert.ok(
          address.startsWith('https://api.github.com/repos/publication-fixture/'),
          'Unexpected network request in the publication fixture'
        );
        assert.equal(init?.credentials ?? (url instanceof Request ? url.credentials : undefined), 'omit');
        const name = new URL(address).pathname.slice('/repos/'.length);
        const remote = JSON.parse(await fs.readFile(fixture.repositories, 'utf8'))[name];
        return remote?.private === false
          ? Response.json({ id: remote.id, full_name: name, private: false, visibility: 'public' })
          : Response.json({ message: 'Not Found' }, { status: 404 });
      });
      try {
        await fs.appendFile(noveltyIndexFile(client.env), 'damaged index row\n');
        await client.run(['sync']);
        assert.equal(await f.collection('attempt_publications').countDocuments(), 0);
        assert.deepEqual((await index.read())![0]!.published, previous);
        assert.deepEqual((await index.read())![0]!.verified, checks);
        const remote = JSON.parse(await fs.readFile(fixture.repositories, 'utf8'));
        remote['publication-fixture/proof-a'].private = false;
        await fs.writeFile(fixture.repositories, JSON.stringify(remote));
        assert.match(await client.run(['sync']), /Recorded 1 public GitHub repository/);
        await client.run(['sync']);
        const recorded = await f.collection('attempt_publications').find().toArray();
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0]!.githubRepositoryId, 901);
        assert.equal(recorded[0]!.verifyCheckId, passed.id);
        assert.deepEqual((await index.read())![0]!.published, previous);
      } finally {
        lookup.mock.restore();
      }
      await assert.rejects(fs.stat(client.env.CH_TEST_NETWORK_MARKER), { code: 'ENOENT' });
    },
    {
      wallClock: true,
      inventory: 0,
      formalize: true,
      noveltyCheck: true,
      publish: true,
      policyDrafts: (_server, drafts) => {
        const modelPolicy = drafts.find(({ kind }) => kind === 'models')!;
        const review = modelPolicy.content.frontier.find(
          ({ model }: { model: { provider: string } }) => model.provider === 'anthropic'
        );
        review.model.modelId = 'claude-sonnet-5-5';
        assert.ok(
          modelPolicy.content.publish.routes.some(
            ({ model }: { model: { provider: string; modelId: string; effort: string } }) =>
              model.provider === 'openai' && model.modelId === 'gpt-6.1-terra' && model.effort === 'medium'
          )
        );
        return drafts;
      },
    }
  );
}

test('installed novelty first use, parallel providers, re-check, cancellation and sync', {
  timeout: 240000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const replay = path.join(f.scratch, 'novelty-lookups.log');
      const client = await recoveryClient(f, replay);
      const stateRoot = client.env.XDG_STATE_HOME!;
      await fs.mkdir(stateRoot, { recursive: true, mode: 0o700 });
      const stateLink = path.join(f.scratch, 'linked-novelty-state');
      await fs.symlink(stateRoot, stateLink);
      const indexFile = noveltyIndexFile(client.env);
      assert.match(await client.run(['novelty', '--yes']), /Nothing to check/);
      assert.equal(
        await fs.access(replay).then(
          () => true,
          () => false
        ),
        false
      );
      const cappedEnv: NodeJS.ProcessEnv = client.env;
      cappedEnv.COLDHARVEST_CHECK_LIMIT_USD = '10';
      const beforeCapped = (await client.audits()).filter((row) => row.kind === 'dispatch').length;
      const capped = await client.run(['check', '--novelty'], { code: 3 });
      assert.match(capped, /Claude Code has no enforceable API-equivalent spend ceiling/);
      assert.match(capped, /Codex CLI has no enforceable API-equivalent spend ceiling/);
      assert.equal((await client.audits()).filter((row) => row.kind === 'dispatch').length, beforeCapped);
      delete cappedEnv.COLDHARVEST_CHECK_LIMIT_USD;
      const route = await client.run(['check', '--novelty']);
      assert.match(route, /gpt-6\.1-terra \(high\): passed/);
      assert.match(route, /claude-sonnet-5-5 \(high\): passed/);
      assert.match(route, /novelty route check passed on the tested subscription routes/);
      assert.match(await client.run(['go']), ended);
      await searchedRegistryOnly(replay);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert(attempt?.eligibleResultId, JSON.stringify(attempt));
      await fs.unlink(indexFile);
      const declined = await client.run(['novelty'], {
        answers: [
          ['Choose the novelty check provider', '\r'],
          ['for earlier work with', '\r'],
        ],
      });
      assert.match(declined, /Novelty check skipped/);
      assert.equal(
        await fs.access(replay).then(
          () => true,
          () => false
        ),
        false
      );
      await fs.unlink(indexFile);
      const configure = async (label: string, delayAfterDispatchMs?: number) => {
        const scenario = packagedScenario() as {
          launchRoles: Record<string, { cases?: { provider: string; scenario: Record<string, unknown> }[] }>;
        };
        const novelty = scenario.launchRoles.novelty_check!;
        if (label === 'first') {
          const source = attempt.problem.sources.find(({ role }) => role === 'original');
          assert(source);
          const research = postSolveNoveltyOutputSchema.parse({
            ...outputFixtures().novelty_check,
            lean: [
              {
                url: source.url,
                repository: null,
                commit: null,
                file: 'Original.lean',
                declaration: 'sourceDeclaration',
                kind: 'proof',
                matchesTarget: 'exact',
                leanVersion: null,
                mathlibVersion: null,
              },
            ],
          });
          for (const { provider, scenario: lane } of novelty.cases!) {
            Object.assign(lane, { research, submissions: [research] });
            if (provider === 'openai') {
              // The first check submits explicitly; also account for the response after that tool call.
              const raw = lane.rawResponses as { id: string; usage: Record<string, number> }[];
              assert.equal(raw.length, 1);
              lane.postSubmitRawResponses = [{ ...raw[0], id: 'novelty-final-response' }];
            } else {
              const searchUsage = lane.searchUsage as Record<string, number>;
              const submitUsage = {
                input_tokens: 5,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 7,
              };
              Object.assign(lane, {
                submitUsage,
                modelUsage: {
                  'claude-sonnet-5-5': {
                    inputTokens: searchUsage.input_tokens! + submitUsage.input_tokens,
                    cacheReadInputTokens: 0,
                    cacheCreationInputTokens: 0,
                    outputTokens: searchUsage.output_tokens! + submitUsage.output_tokens,
                    webSearchRequests: 1,
                  },
                },
              });
            }
          }
        }
        if (label === 'repeat')
          novelty.cases!.find(({ provider }) => provider === 'openai')!.scenario.research = {
            kind: 'synthetic_invalid_novelty',
          };
        Object.assign(novelty, {
          noveltyBarrier: label,
          ...(delayAfterDispatchMs ? { delayAfterDispatchMs } : {}),
        });
        await client.scenario(scenario);
      };
      // go-v2.79: a sign-in made before go-v2.29 (as this machine and the service both have it) is served under this
      // client's own revision, so every novelty check and sync below runs without a new sign-in.
      const accountFile = launchAccountFile(client.env);
      const aged = JSON.parse(await fs.readFile(accountFile, 'utf8'));
      for (const entry of aged.accounts) entry.sessionRevision = 'go-v2.28';
      await fs.writeFile(accountFile, JSON.stringify(aged), { mode: 0o600 });
      const sessions = await f
        .collection('sessions')
        .updateMany(
          { clientContractRevision: researchContractRevision },
          { $set: { clientContractRevision: 'go-v2.28' } }
        );
      assert.ok(sessions.matchedCount > 0);
      await configure('first');
      const output = await client.run(['novelty', attempt.problem.target, '--yes']);
      assert.match(output, /Searching scholarly sources and Lean projects/);
      assert.doesNotMatch(output, /earlier version of/);
      assert.match(output, /No earlier record found\nCoverage: No earlier work read in full\./);
      // #92 B4: one card, with the readable report in the results folder. #179 W8l: its time in place of its cost.
      assert.match(output, /Reviewing the evidence…/);
      assert.match(output, /Time: (?:\d+h )?(?:\d+m )?\d+[sm]/);
      assert.doesNotMatch(output, /Cost: |\$\d/);
      // N2b (go-v2.29): the card states the binary answer; gap counts stay in the report's Details.
      assert.doesNotMatch(output, /inconclusive|Search gaps: /i);
      assert.ok(output.includes('Next: ch verify ' + attempt.problem.target + '\n'));
      const calls = (await client.audits()).filter((row) => row.kind === 'dispatch' && row.barrier === 'first');
      assert.deepEqual(calls.map(({ provider }) => provider).sort(), ['claude', 'codex']);
      const requests = await Promise.all(
        calls.map((row) =>
          fs.readFile(path.join(row.evidence, 'prepared.json'), 'utf8').then((bytes) => JSON.parse(bytes).request)
        )
      );
      assert.equal(requests[0].user, requests[1].user, 'both providers see the exact same frozen input');
      assert(
        requests.every(({ user, task }) => user.includes('OpenAlex') && task.launch.outputRole === 'novelty_check')
      );
      const first = (await index.read())![0]!.noveltyCheck[0]!;
      const reportFile = path.join(
        path.dirname(launchJournalRoot(client.env)),
        'novelty-checks',
        account.accountId,
        first.id,
        'report.json'
      );
      const report = JSON.parse(await fs.readFile(reportFile, 'utf8'));
      assert.equal(report.id, first.id);
      assert.equal(first.verdict, 'no_prior_found');
      for (const { delivery } of first.providers) {
        assert.equal(delivery.output?.lean[0]?.declaration, 'sourceDeclaration');
        assert.equal(delivery.output?.lean[0]?.kind, 'proof');
        assert.equal(delivery.output?.lean[0]?.matchesTarget, 'unclear');
      }
      assert.deepEqual(report.providers, first.providers);
      assert.deepEqual(report.input, first.input);
      const reportRow = /\nReport: (.+novelty\.md)\n/.exec(output);
      assert(reportRow, output);
      assert.match(
        await fs.readFile(reportRow[1]!, 'utf8'),
        /^# Novelty checks\n\n## No earlier record found \(no earlier work was read in full\)\. — /
      );

      assert.ok(first.input.claim.findings);
      for (const request of requests) {
        assert.deepEqual(
          request.task.launch.context.findingIds,
          first.input.claim.findings.map((f) => f.findingId)
        );
        assert.ok(request.system.includes(first.input.searchInstructions!));
      }
      assert.equal(first.resultRevisionId, attempt.eligibleResultId);
      assert.equal(first.providers.length, 2);
      assert(
        first.providers.every(
          ({ delivery }) => delivery.output?.kind === 'novelty_check' && delivery.spendMicrousd !== null
        )
      );
      assert(first.input.lookups.some(({ service, hits }) => service === 'OpenAlex' && hits > 0));
      assert.match(await fs.readFile(replay, 'utf8'), /codeload\.github\.com/);
      const blocked = client.env.CH_TEST_NOVELTY_MUTATION_BLOCK!;
      const pending = path.join(
        path.dirname(launchJournalRoot(client.env)),
        'novelty-checks',
        account.accountId,
        'pending',
        attempt.attemptId + '.json'
      );
      const recover = async (label: string, operation: 'deliver' | 'finish', count: number) => {
        await configure(label);
        await fs.writeFile(blocked, operation);
        const failed = await client.run(['novelty', attempt.attemptId, '--yes'], { code: 4 });
        assert.match(failed, /evidence was retained.*sync.*without running providers/);
        assert.match(failed, /Check time (?:\d+h )?(?:\d+m )?\d+[sm] this session\./);
        const attempts = auditEntries(await fs.readFile(blocked + '.observed', 'utf8'));
        const keys = new Set(attempts.map(({ key }) => key));
        assert.equal(keys.size, operation === 'deliver' ? 2 : 1);
        assert.equal(attempts.length, keys.size * 2, 'each retry used its original key');
        assert.equal(await f.collection('novelty_checks').countDocuments({ attemptId: attempt.attemptId }), count - 1);
        assert.equal(await f.collection('novelty_check_sessions').countDocuments({ attemptId: attempt.attemptId }), 1);
        if (operation === 'deliver') {
          const before = JSON.parse(await fs.readFile(pending, 'utf8')).check;
          assert.equal(before.deliveries.length, 2);
          const dispatches = (await client.audits()).filter(({ kind }) => kind === 'dispatch').length;
          await fs.writeFile(blocked, 'interrupt-recovery-deliver');
          const stopped = await client.run(['novelty', attempt.attemptId, '--yes'], { code: 130 });
          assert.match(stopped, /Novelty recovery interrupted.*sync.*retained check/);
          assert.deepEqual(JSON.parse(await fs.readFile(pending, 'utf8')).check, before);
          assert.equal(
            await f.collection('novelty_check_sessions').countDocuments({ attemptId: attempt.attemptId }),
            1
          );
          assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, dispatches);
        }
        await fs.unlink(blocked);
        await fs.unlink(blocked + '.observed');
        const before = (await client.audits()).filter((row) => row.kind === 'dispatch').length;
        const pendingId = JSON.parse(await fs.readFile(pending, 'utf8')).check.id;
        const standalone = path.join(path.dirname(path.dirname(reportFile)), pendingId, 'report.json');
        if (operation === 'finish')
          await fs.writeFile(standalone, 'Existing immutable report', { flag: 'wx', mode: 0o600 });
        // Reconcile through the configured state alias after the native dispatch has settled.
        client.env.XDG_STATE_HOME = stateLink;
        try {
          const synchronized = await client.run(['sync']);
          assert.match(synchronized, /Recovered a stored novelty check/);
          if (operation === 'deliver') assert.match(synchronized, /Full report/);
          else {
            assert.match(synchronized, /standalone local copy could not be written/);
            assert.match(synchronized, /Run index:/);
            assert.equal(await fs.readFile(standalone, 'utf8'), 'Existing immutable report');
          }
        } finally {
          client.env.XDG_STATE_HOME = stateRoot;
        }
        assert.equal((await client.audits()).filter((row) => row.kind === 'dispatch').length, before);
        assert.equal(await f.collection('novelty_check_sessions').countDocuments({ attemptId: attempt.attemptId }), 0);
        const recovered = (await index.read())![0]!.noveltyCheck;
        assert.equal(recovered.length, count);
        return recovered;
      };
      const afterDelivery = await recover('repeat', 'deliver', 2);
      const incomplete = afterDelivery.find(({ id }) => id !== first.id)!;
      const recoveredReport = JSON.parse(
        await fs.readFile(path.join(path.dirname(path.dirname(reportFile)), incomplete.id, 'report.json'), 'utf8')
      );
      assert.deepEqual(recoveredReport.providers, incomplete.providers);
      assert.equal(recoveredReport.id, incomplete.id);
      assert.equal(incomplete.verdict, 'inconclusive');
      assert.deepEqual(
        incomplete.providers.map(({ delivery }) => [delivery.provider, delivery.output !== null]).sort(),
        [
          ['anthropic', true],
          ['openai', false],
        ]
      );
      assert(incomplete.providers.find(({ delivery }) => delivery.provider === 'openai')?.delivery.failure);
      const beforeCrash = await recover('finish', 'finish', 3);
      await configure('crash');
      await fs.writeFile(blocked, 'receipt-crash');
      await client.run(['novelty', attempt.attemptId, '--yes'], { code: null });
      const crashed = JSON.parse(await fs.readFile(pending, 'utf8')).check;
      assert.equal(crashed.deliveries.length, 0, 'terminal adapter receipts have not been copied');
      assert.equal(crashed.executions.length, 2);
      assert(
        (await fs.readdir(path.dirname(pending))).some(
          (name) => name.startsWith(path.basename(pending) + '.') && name.endsWith('.tmp')
        ),
        'the killed writer left staged receipt bytes'
      );
      const crashCalls = (await client.audits()).filter((row) => row.kind === 'dispatch' && row.barrier === 'crash');
      assert.equal(crashCalls.length, 2);
      for (const call of crashCalls) {
        assert.equal(
          JSON.parse(await fs.readFile(path.join(call.evidence, 'outcome.json'), 'utf8')).outcome.state,
          'returned'
        );
      }
      // The stored check cannot be read, so the pending check is not settled: the sync is incomplete for it.
      await fs.writeFile(blocked, 'read-check');
      const disconnected = await client.run(['sync'], { code: 4 });
      assert.match(disconnected, /Check time (?:\d+h )?(?:\d+m )?\d+[sm] this session\./);
      assert.match(disconnected, /evidence is still pending/);
      assert.doesNotMatch(disconnected, /usage unavailable/);
      const local = JSON.parse(await fs.readFile(pending, 'utf8')).check;
      assert.equal(local.deliveries.length, 2);
      assert.ok(
        local.deliveries.every(
          (row: { delivery: { spendMicrousd: number | null } }) => row.delivery.spendMicrousd !== null
        )
      );
      assert.equal(
        await f.collection('novelty_checks').countDocuments({ attemptId: attempt.attemptId }),
        beforeCrash.length
      );
      await fs.unlink(blocked);
      assert.match(await client.run(['sync']), /Recovered a stored novelty check/);
      assert.equal(
        (await client.audits()).filter((row) => row.barrier === 'crash' && row.kind === 'dispatch').length,
        2
      );
      const beforeCancel = (await index.read())![0]!.noveltyCheck;
      assert.equal(beforeCancel.length, 4);
      const restored = beforeCancel.find(({ id }) => !beforeCrash.some((check) => check.id === id))!;
      assert(restored.providers.every(({ delivery }) => delivery.output && delivery.spendMicrousd !== null));
      // Both adapters have priced terminal receipts, but neither result reached the journal before Ctrl-C.
      await configure('cancel-after-usage');
      await fs.writeFile(blocked, 'receipt-interrupt');
      const pricedCancellation = await client.run(['novelty', attempt.attemptId, '--yes'], { code: 130 });
      assert.match(pricedCancellation, /Check time (?:\d+h )?(?:\d+m )?\d+[sm] this session\./);
      assert.doesNotMatch(pricedCancellation, /usage unavailable/);
      // #164: the next step (confirm the cancellation with sync) is said after the interruption.
      assert.match(
        pricedCancellation,
        /Novelty check interrupted\.[\s\S]*cancellation is pending\. Run \S+ sync to confirm it\./
      );
      await fs.unlink(blocked);
      const recoveredCancellation = await client.run(['sync']);
      assert.match(recoveredCancellation, /Check time (?:\d+h )?(?:\d+m )?\d+[sm] this session\./);
      assert.match(recoveredCancellation, /pending novelty check was cancelled/);
      assert.equal(
        (await client.audits()).filter((row) => row.kind === 'dispatch' && row.barrier === 'cancel-after-usage').length,
        2
      );
      assert.equal(await f.collection('novelty_checks').countDocuments({ attemptId: attempt.attemptId }), 4);
      assert.equal(await f.collection('novelty_check_sessions').countDocuments({ attemptId: attempt.attemptId }), 0);
      await configure('cancel', 8000);
      await fs.writeFile(blocked, 'cancel');
      const interrupted = await client.run(['novelty', attempt.attemptId, '--yes'], {
        code: 130,
        async during(child, signal) {
          for (;;) {
            const active = (await client.audits()).filter((row) => row.kind === 'dispatch' && row.barrier === 'cancel');
            if (active.length === 2) {
              child.kill('SIGINT');
              return;
            }
            await delay(30, undefined, { signal });
          }
        },
      });
      // #164: the next step (confirm the cancellation with sync) is said after the interruption.
      assert.match(
        interrupted,
        /Novelty check interrupted\.[\s\S]*cancellation is pending\. Run \S+ sync to confirm it\./
      );
      assert.equal(await f.collection('novelty_checks').countDocuments({ attemptId: attempt.attemptId }), 4);
      // go-v2.53 (#162): each check finished by the command that ran it sent its measured time, once per check.
      const checkIds = (await f.collection('novelty_checks').find({ attemptId: attempt.attemptId }).toArray()).map(
        (row: { _id: unknown }) => String(row._id)
      );
      const timed = await f.collection('stage_durations').find({ part: 'novelty_check' }).toArray();
      assert.ok(timed.length >= 1 && timed.length <= checkIds.length, JSON.stringify(timed));
      for (const row of timed) {
        assert.ok(checkIds.includes(String(row.sourceId)), JSON.stringify(row));
        assert.ok(Number.isInteger(row.elapsedMs) && row.elapsedMs >= 0, JSON.stringify(row));
      }
      assert.equal(await f.collection('novelty_check_sessions').countDocuments({ attemptId: attempt.attemptId }), 1);
      await fs.unlink(blocked);
      await fs.unlink(indexFile);
      const synchronized = await client.run(['sync']);
      assert.match(synchronized, /pending novelty check was cancelled/);
      assert.match(synchronized, /Run index rebuilt with 1 attempt/);
      assert.equal(await f.collection('novelty_check_sessions').countDocuments({ attemptId: attempt.attemptId }), 0);
      assert.deepEqual((await index.read())![0]!.noveltyCheck, beforeCancel);
      await fs.writeFile(pending, 'corrupt fixture', { mode: 0o600 });
      const localDamage = await client.run(['sync']);
      assert.match(localDamage, /Pending novelty check evidence could not be reconciled/);
      assert.match(localDamage, /Run index rebuilt with 1 attempt/);
      assert.equal(await fs.readFile(pending, 'utf8'), 'corrupt fixture');
      assert.equal(
        await fs.access(path.join(f.scratch, 'network-denied.log')).then(
          () => true,
          () => false
        ),
        false
      );
    },
    { wallClock: true, noveltyCheck: true }
  );
});

/** A report of a check that could not open an earlier paper which may hold the same result. */
/** Words as lines that fit a synthetic page. */
const wrapped = (words: readonly string[]) => words.join(' ').replace(/((?:\S+ ){9}\S+) /gu, '$1\n');

const blockedPaper = (url: string) => ({
  verdict: 'inconclusive',
  sources: [
    {
      url,
      title: 'An earlier paper',
      authors: null,
      year: 2025,
      relation: 'same_result',
      evidenceKind: 'proof',
      evidence: 'The abstract states the same lemma.',
      access: 'blocked',
    },
  ],
  coverage: [{ url, kind: 'unavailable', material: true, detail: 'The paper could not be opened.' }],
});

test('go-v2.80: installed novelty --update gives the checkers a person’s copy; its file and text never reach the service', {
  timeout: 300000,
}, async (t) => {
  const missing = await sandboxExtractor.missing(AbortSignal.timeout(60_000));
  if (missing) return t.skip(missing);
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f, path.join(f.scratch, 'novelty-lookups.log'));
      const marker = 'updatemarker' + randomUUID().replaceAll('-', '');
      const pages = Array.from({ length: 6 }, (_, page) =>
        wrapped(Array.from({ length: 60 }, (_, word) => 'lemma' + (page * 60 + word).toString(36)))
      );
      const name = 'private-copy-' + randomUUID() + '.pdf';
      const file = path.join(f.scratch, name);
      await fs.writeFile(file, syntheticPdf([...pages.slice(0, 5), pages[5]! + '\n' + marker]));
      const bodies = path.join(f.scratch, 'service-bodies.log');
      Object.assign(client.env, { CH_TEST_SERVICE_BODIES: bodies });
      assert.match(await client.run(['go']), ended);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert(attempt?.eligibleResultId, JSON.stringify(attempt));
      const paper = 'https://papers.example.org/article/1';
      const oneLine = (output: string) => output.replace(/[│╮╯]/gu, ' ').replace(/\s+/gu, ' ');
      const update = ['novelty', attempt.attemptId, '--update', '--paper', paper, '--file', file];
      // No check named the paper yet: nothing is read or started.
      assert.match(await client.run([...update, '--yes'], { code: 2 }), /has no novelty check yet/);
      await answerNovelty(client, blockedPaper(paper));
      assert.match(
        oneLine(await client.run(['novelty', attempt.attemptId, '--yes'])),
        /If you have a paper this check could not read in full, run \S+ novelty \S+ --update/
      );
      // Pages 2-3 of it, with its first page. The command dies once both receipts are in; sync delivers what the
      // reviewers said, judged by the papers the saved request names.
      const judged = (match: string, note: string) => ({ suppliedPapers: [{ url: paper, match, note }] });
      await answerNovelty(client, {
        ...blockedPaper(paper),
        ...judged('named_paper', 'Pages 4-6 may hold the lemma.'),
      });
      const blocked = client.env.CH_TEST_NOVELTY_MUTATION_BLOCK!;
      await fs.writeFile(blocked, 'receipt-crash');
      const part = oneLine(await client.run([...update, '--pages', '2-3', '--yes'], { code: null }));
      assert.match(part, /3 of 6 pages will be read: pages 1-3\. Page 1 goes with them/);
      assert.match(part, /never receives your file, its name or its full text/);
      await fs.unlink(blocked);
      assert.match(await client.run(['sync']), /Recovered a stored novelty check/);
      // The same pages again could not settle it, which is said; the whole paper can.
      await answerNovelty(client, judged('named_paper', 'Its title and abstract match.'));
      const whole = oneLine(await client.run([...update, '--yes']));
      assert.match(whole, /All 6 pages will be read\./);
      assert.match(whole, /it is the paper\. Its title and abstract match\./);
      // A later check here is given the copy without being asked. Both reviewers now say it is another paper: it is said,
      // and not used again.
      await answerNovelty(client, judged('other_paper', 'It is a survey by others.'));
      const later = oneLine(await client.run(['novelty', attempt.attemptId, '--yes']));
      assert.match(
        later,
        /Your copy of https:\/\/papers\.example\.org\/article\/1 from before will be read again \(the whole paper\)/
      );
      assert.match(later, /it is another paper\. It is a survey by others\./);
      assert.match(later, /A copy that is another paper is not used again\./);

      const checks = (await index.read())![0]!.noveltyCheck.toSorted((a, b) => a.checkedAt.localeCompare(b.checkedAt));
      assert.equal(checks.length, 4);
      assert.equal(checks[0]!.input.papers, undefined);
      const rows = checks.slice(1).map((check) => (check.input.papers ?? []) as Record<string, unknown>[]);
      for (const [given, pageRanges] of rows.map((row, at) => [row, at ? [1, 6] : [1, 3]] as const)) {
        assert.equal(given.length, 1);
        const { textSha256, characters, ...row } = given[0]!;
        assert.deepEqual(row, {
          kind: 'supplied',
          url: paper,
          pageRanges: [{ from: pageRanges[0], to: pageRanges[1] }],
          pages: pageRanges[1],
          totalPages: 6,
        });
        assert.match(String(textSha256), /^[a-f0-9]{64}$/);
        assert.ok(Number(characters) > 200);
      }
      assert.equal(rows[2]![0]!.textSha256, rows[1]![0]!.textSha256);
      for (const [at, match] of ['named_paper', 'named_paper', 'other_paper'].entries())
        for (const { delivery } of checks[at + 1]!.providers)
          assert.deepEqual(
            delivery.output?.suppliedPapers?.map(({ url, match }) => [url, match]),
            [[paper, match]],
            JSON.stringify(delivery)
          );
      const saved = path.join(
        path.dirname(launchJournalRoot(client.env)),
        'novelty-checks',
        account.accountId,
        'supplied',
        attempt.eligibleResultId + '.json'
      );
      assert.deepEqual(JSON.parse(await fs.readFile(saved, 'utf8')), { version: 1, papers: [] });
      // The reviewers had the text; no request to the service held it, or the file's name.
      const holding: string[] = [];
      for (const entry of await fs.readdir(client.env.HOME!, { recursive: true, withFileTypes: true }))
        if (entry.isFile()) {
          const text = await fs.readFile(path.join(entry.parentPath, entry.name));
          if (text.includes(marker)) holding.push(entry.name);
          assert(!text.includes(name), entry.name + ' names the file');
        }
      assert(
        holding.some((held) => ['request.pending.json', 'prepared.json'].includes(held)),
        JSON.stringify(holding)
      );
      const sent = (await fs.readFile(bodies, 'utf8')).trim().split('\n');
      assert.ok(sent.some((line) => line.startsWith('/v2/novelty/checks')));
      for (const line of sent) {
        const [route, body] = line.split(' ');
        const bytes = Buffer.from(body ?? '', 'base64');
        const plain = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
        assert(!plain.includes(marker) && !plain.includes(name), route + ' was sent the paper or its name');
      }
    },
    { wallClock: true, noveltyCheck: true }
  );
});

test('HB32: installed novelty reads an open PDF for its checker; the text never reaches the service', {
  timeout: 240000,
}, async (t) => {
  // The installed command reads with the machine's own sandboxed reader, as the owner's will.
  const missing = await sandboxExtractor.missing(AbortSignal.timeout(60_000));
  if (missing) return t.skip(missing);
  await withLaunchCoupled(
    t,
    async (f) => {
      const replay = path.join(f.scratch, 'novelty-lookups.log');
      const client = await recoveryClient(f, replay);
      // A marker only the paper's text holds, at word 100 of a passage the provider quotes whole: the copied-passage
      // cut keeps the first 40 words, so no row, report, record, artifact or request body may carry it.
      const marker = 'hbmarker' + randomUUID().replaceAll('-', '');
      const words = Array.from({ length: 120 }, (_, i) => (i === 100 ? marker : 'theta' + i.toString(36)));
      const passage = words.join(' ');
      const pages = Array.from({ length: 20 }, (_, k) => words.slice(k * 6, k * 6 + 6).join(' '));
      const pdf = path.join(f.scratch, 'paper.pdf');
      await fs.writeFile(pdf, syntheticPdf(pages));
      const bodies = path.join(f.scratch, 'service-bodies.log');
      Object.assign(client.env, { CH_TEST_NOVELTY_PDF: pdf, CH_TEST_SERVICE_BODIES: bodies });
      assert.match(await client.run(['go']), ended);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert(attempt?.eligibleResultId, JSON.stringify(attempt));
      const paper = 'https://papers.example.org/article/1';
      // The first check could not open the paper: an earlier proof it names, blocked to it.
      await answerNovelty(client, blockedPaper(paper));
      assert.doesNotMatch(await client.run(['novelty', '--yes']), /Reading open papers/);
      // The second check reads it for its checker, whose report quotes the whole passage. The command is killed once
      // both receipts are in, so sync rebuilds each delivery from its saved request and receipt.
      await answerNovelty(client, { summary: 'The earlier paper reads: ' + passage + '.' });
      const blocked = client.env.CH_TEST_NOVELTY_MUTATION_BLOCK!;
      await fs.writeFile(blocked, 'receipt-crash');
      await client.run(['novelty', attempt.attemptId, '--yes'], { code: null });
      await fs.unlink(blocked);
      assert.match(await client.run(['sync']), /Recovered a stored novelty check/);
      // A third check reads it again and delivers live.
      assert.match(await client.run(['novelty', attempt.attemptId, '--yes']), /Reading open papers/);
      const checks = (await index.read())![0]!.noveltyCheck.toSorted((a, b) => a.checkedAt.localeCompare(b.checkedAt));
      assert.equal(checks.length, 3);
      assert.deepEqual(checks[2]!.input.papers, checks[1]!.input.papers);
      assert.equal(checks[0]!.input.papers, undefined);
      const rows = (checks[1]!.input.papers ?? []) as Record<string, unknown>[];
      assert.equal(rows.length, 1);
      const { pdfSha256, textSha256, extractor, characters, ...row } = rows[0]!;
      assert.deepEqual(row, {
        kind: 'read',
        url: paper,
        pdfUrl: paper,
        license: null,
        pages: 20,
        totalPages: 20,
        cut: false,
      });
      assert.equal(
        pdfSha256,
        createHash('sha256')
          .update(await fs.readFile(pdf))
          .digest('hex')
      );
      assert.match(String(textSha256), /^[a-f0-9]{64}$/);
      assert.ok(Number(characters) > passage.length);
      assert.equal((extractor as { name: string }).name, sandboxExtractor.name);
      // Each lane's delivery, recovered and live, kept the passage's first 40 words and cut the rest where it stood,
      // with the page the cut starts on (six words a page).
      for (const { delivery } of [...checks[1]!.providers, ...checks[2]!.providers]) {
        assert.ok(delivery.output, JSON.stringify(delivery));
        assert.ok(
          delivery.output.summary.startsWith(
            'The earlier paper reads: ' + words.slice(0, 40).join(' ') + copiedMark(80, 7)
          ),
          delivery.output.summary
        );
        assert.match(delivery.output.summary, /copied word for word from a paper’s text/);
      }
      // The text was kept only in this machine's private state, and given to the checker from there ...
      const holding: string[] = [];
      for (const entry of await fs.readdir(client.env.HOME!, { recursive: true, withFileTypes: true }))
        if (entry.isFile() && (await fs.readFile(path.join(entry.parentPath, entry.name))).includes(marker))
          holding.push(path.join(entry.parentPath, entry.name));
      const kept = holding.filter((file) => /\/papers\/[a-f0-9]{64}\.txt$/.test(file));
      assert.equal(kept.length, 1, JSON.stringify(holding));
      assert.equal((await fs.stat(kept[0]!)).mode & 0o777, 0o600);
      assert(
        holding.some((file) => ['request.pending.json', 'prepared.json'].includes(path.basename(file))),
        'a lane request holds the text: ' + JSON.stringify(holding)
      );
      // ... no request the command sent the service held any of it, as sent or unpacked ...
      const unpacked = (bytes: Buffer) => [
        bytes,
        ...(bytes[0] === 0x1f && bytes[1] === 0x8b ? [gunzipSync(bytes)] : []),
      ];
      const sent = (await fs.readFile(bodies, 'utf8')).trim().split('\n');
      assert.ok(sent.some((line) => line.startsWith('/v2/novelty/checks')));
      for (const line of sent) {
        const [route, body] = line.split(' ');
        for (const bytes of unpacked(Buffer.from(body ?? '', 'base64')))
          assert(!bytes.includes(marker), route + ' was sent the paper text');
      }
      // ... and no record or stored artifact the service keeps holds any of it.
      let scanned = 0;
      const artifacts = new Map<string, Buffer[]>();
      const binaries = (value: unknown, found: Buffer[] = []): Buffer[] => {
        // Stored bytes come back as a Buffer (the server's driver promotes them) or a BSON Binary.
        const bson = value as { _bsontype?: string; buffer?: Uint8Array } | null;
        if (value instanceof Uint8Array) found.push(Buffer.from(value));
        else if (bson?._bsontype === 'Binary') found.push(Buffer.from(bson.buffer!));
        else if (value && typeof value === 'object') for (const item of Object.values(value)) binaries(item, found);
        return found;
      };
      for (const database of f.databases())
        for (const { name } of await database.listCollections({}, { nameOnly: true }).toArray())
          for (const document of await database.collection(name).find({}).toArray()) {
            scanned++;
            assert(!JSON.stringify(document).includes(marker), database.databaseName + '.' + name + ' holds the text');
            for (const bytes of binaries(document).flatMap(unpacked))
              assert(!bytes.includes(marker), database.databaseName + '.' + name + ' holds the text in bytes');
            const content = binaries(document.content)[0];
            if (name === 'artifact_contents' && content) {
              const chunks = artifacts.get(String(document.artifactId)) ?? [];
              chunks[Number(document.chunkIndex)] = content;
              artifacts.set(String(document.artifactId), chunks);
            }
          }
      assert(scanned > 0 && artifacts.size > 0);
      // Each stored artifact, whole, as stored and (when gzip) unpacked.
      for (const [id, chunks] of artifacts)
        for (const bytes of unpacked(Buffer.concat(chunks)))
          assert(!bytes.includes(marker), 'artifact ' + id + ' holds the paper text');
    },
    { wallClock: true, noveltyCheck: true }
  );
});

test('installed novelty uses the chosen non-default subscription for one check', { timeout: 120000 }, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f, path.join(f.scratch, 'novelty-lookups.log'));
      assert.match(await client.run(['go']), ended);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      const selector = { _id: f.account.participant.id };
      const before = await f.collection('participants').findOne(selector);
      const other = before!.defaultProvider === 'openai' ? 'anthropic' : 'openai';
      // go-v2.66 (Batch D1): the supplied DOI's registry metadata is frozen into the start, which the server accepts.
      await client.run(['novelty', attempt!.attemptId, '--formalizer', other, '--doi', '10.5281/zenodo.42', '--yes']);
      const [check] = (await index.read())![0]!.noveltyCheck;
      const registered = check!.input.lookups.filter(({ service }) => service === 'DOI metadata');
      assert.equal(registered[0]?.query, 'DOI 10.5281/zenodo.42');
      assert.equal(registered[0]?.results[0]?.title, 'Synthetic registry record');
      const replayed = await fs.readFile(path.join(f.scratch, 'novelty-lookups.log'), 'utf8');
      assert.match(replayed, /^api\.datacite\.org$/m);
      assert.deepEqual(
        check!.providers.map(({ profile: { model } }) => [model.provider, model.mode]),
        [[other, 'subscription']]
      );
      const after = await f.collection('participants').findOne(selector);
      assert.deepEqual(after!.providers, before!.providers);
      assert.equal(after!.defaultProvider, before!.defaultProvider);
    },
    { wallClock: true, noveltyCheck: true }
  );
});

test('installed novelty starts only offered routes usable on this machine, including an API-key fallback', {
  timeout: 180000,
}, async (t) => {
  const openai = { provider: 'openai', mode: 'subscription' } as const;
  const anthropic = { provider: 'anthropic', mode: 'subscription' } as const;
  const apiKey = { provider: 'anthropic', mode: 'api_key' } as const;
  await withLaunchCoupled(
    t,
    async (f) => {
      const participant = { _id: f.account.participant.id };
      const preferences = (providers: typeof f.routes) =>
        f
          .collection('participants')
          .updateOne(participant, { $set: { providers, defaultProvider: providers[0]!.provider } });
      await preferences([openai, anthropic]);
      const replay = path.join(f.scratch, 'novelty-lookups.log');
      const client = await recoveryClient(f, replay);
      assert.match(await client.run(['go']), ended);
      await searchedRegistryOnly(replay);
      const accounts = new LaunchAccounts(launchAccountFile(client.env));
      const account = (await accounts.active())!;
      assert.equal(account.keys.anthropic, null);
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert(attempt?.eligibleResultId);
      const check = ['novelty', attempt.attemptId, '--yes'];

      await preferences([apiKey]);
      assert.match(await client.run(check, { code: 3 }), /No enabled provider route can run this novelty check/);
      await assert.rejects(fs.access(replay), { code: 'ENOENT' });
      assert.equal(await f.collection('novelty_check_sessions').countDocuments(), 0);
      assert.equal(await f.collection('novelty_checks').countDocuments(), 0);

      await preferences([openai, apiKey]);
      const offered = await f.service.call('listNoveltyLanes', {}, undefined, account.receipt!, f.signal);
      assert.deepEqual(
        offered.lanes.map(({ profile: { model } }) => ({ provider: model.provider, mode: model.mode })),
        [openai, apiKey]
      );
      await client.run(check);
      const [stored] = (await index.read())![0]!.noveltyCheck;
      assert.deepEqual(
        stored!.providers.map(({ profile: { model } }) => ({ provider: model.provider, mode: model.mode })),
        [openai]
      );
      const dispatches = (await client.audits()).filter(
        (entry) => entry.kind === 'dispatch' && entry.outputRole === 'novelty_check' && !modelAccessProbe(entry)
      );
      assert.deepEqual(
        dispatches.map(({ provider }) => provider),
        ['codex']
      );

      await accounts.update(account.accountId, {
        keys: { ...account.keys, anthropic: 'sk-SYNTHETIC-NATIVE-claude' },
        disclosures: { ...account.disclosures, byok: BYOK_VERSION },
      });
      await client.scenario({ ...packagedScenario(), nativeApiKeyProvider: 'claude' });
      await preferences([openai, anthropic, apiKey]);
      const fallback = await f.service.call('listNoveltyLanes', {}, undefined, account.receipt!, f.signal);
      assert.deepEqual(
        fallback.lanes.map(({ profile: { model } }) => ({ provider: model.provider, mode: model.mode })),
        [openai, apiKey]
      );
      await client.run(check);
      const checks = (await index.read())![0]!.noveltyCheck;
      assert.equal(checks.length, 2);
      const withFallback = checks.find(({ providers }) => providers.length === 2);
      assert(withFallback);
      assert.deepEqual(
        withFallback.providers.map(({ profile: { model } }) => ({ provider: model.provider, mode: model.mode })),
        [openai, apiKey]
      );
      assert(withFallback.providers.every(({ delivery }) => delivery.output?.kind === 'novelty_check'));

      // A command-local provider selection uses its available API-key route.
      await client.run([...check, '--formalizer', 'anthropic']);
      const paid = (await index.read())![0]!.noveltyCheck.find(
        (check) => check.providers.length === 1 && check.providers[0]?.profile.model.mode === 'api_key'
      );
      assert.equal(paid?.providers[0]?.profile.model.provider, 'anthropic');
    },
    {
      wallClock: true,
      noveltyCheck: true,
      routes: [openai, anthropic, apiKey],
      policyDrafts: (_server, drafts) => {
        const models = drafts.find(({ kind }) => kind === 'models').content;
        models.postSolveNovelty.routes = models.postSolveNovelty.routes.filter(
          ({ model }: { model: { provider: string; mode: string } }) =>
            model.provider !== 'anthropic' || model.mode !== 'subscription'
        );
        return drafts;
      },
    }
  );
});

test('installed go recovers from guarded output and reports the other lane reaching its scratch allowance', {
  timeout: 180000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      Object.assign(client.env, { CH_TEST_SMALL_SCRATCH: '1' });
      await fs.symlink('/usr/bin/python3', path.join(f.scratch, 'native', 'python3'));
      const scenario = packagedScenario() as Record<string, any>;
      const solve = scenario.launchRoles.compact_solve;
      solve.cases = [
        {
          provider: 'anthropic',
          scenario: {
            bashCommands: [...solve.bashCommands, { command: 'guarded control.log writer', guardedWriter: true }],
          },
        },
        { provider: 'openai', scenario: { mode: 'exec_hang', fillScratch: { growBytes: 4096 } } },
      ];
      await client.scenario(scenario);
      const output = await client.run(['go']);
      assert.match(output, /Solving…\n(?:.*\n)*Solving · Anthropic: returned\n/);
      assert.match(output, /OpenAI solve: stopped \(computation_budget\)/);
      assert.match(output, /local scratch allowance of 8 KiB \(8,192 bytes\)/);
      assert.match(output, /growing\.bin/);
      const events = (await client.audits()).filter((row) => row.kind === 'guarded_writer');
      assert.equal(events.length, 1);
      const event = events[0];
      assert.ok(event.bytes > 0 && event.bytes < 8192);
      assert.match(event.report, /ColdHarvest stopped the diagnostic.*"control\.log"/);
      const rows = await f.collection('executions').find({ role: 'solve' }).toArray();
      assert.equal(rows.length, 2);
      assert.ok(rows.some((row: any) => row.clientExecutionId === event.executionId));
      assert.ok(
        rows.some(
          (row: any) => row.clientExecutionId !== event.executionId && row.settlement?.cause === 'computation_budget'
        )
      );
      const accepted = path.join(f.scratch, 'home', 'state');
      const receipts = (await fs.readdir(accepted, { recursive: true })).filter((file) =>
        file.endsWith(path.join(event.executionId, 'submissions.ndjson'))
      );
      assert.equal(receipts.length, 1);
      const calls = (await fs.readFile(path.join(accepted, receipts[0]!), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(calls.filter((call) => call.accepted).length, 1);
      assert.equal((await client.invocations()).at(-1)?.workflow?.status, 'completed');
    },
    { wallClock: true }
  );
});

test('installed run completes an imported legacy target without changing its source', {
  timeout: 180000,
}, async (t) => {
  let targetId = '',
    versionId = '';
  let sourceSnapshot: () => Promise<unknown>;
  let original: unknown;
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      assert.match(await client.run(['run', 'CH-77']), ended);
      const entries = await client.invocations();
      assert.equal(entries.length, 1);
      const invocation = entries[0]!;
      assert.equal(invocation.command, 'run');
      assert.equal(invocation.workflow!.status, 'completed');
      assert.equal(invocation.workflow!.selection!.targetId, targetId);
      const run = await f.collection('runs').findOne({ _id: invocation.workflow!.runId });
      assert.equal(run.targetVersionId, versionId);
      assert.equal(await f.collection('targets').countDocuments(), 1);
      assert.equal(await f.collection('target_versions').countDocuments(), 2);
      const calls = (await client.audits()).filter((entry) => entry.kind === 'dispatch');
      assert.equal(calls.length, 6);
      assert(!calls.some((entry) => entry.role === 'scout' || entry.role === 'target_resolution'));
      assert.deepEqual(await sourceSnapshot(), original);
    },
    {
      wallClock: true,
      async beforeSeed({ server, store, port, cleanup }) {
        const load = (file: string) => import(pathToFileURL(path.join(server.root, file)).href);
        const [legacy, fixtures, importer] = await Promise.all([
          load('tests/helpers/legacy-db.mts'),
          load('tests/helpers/db-fixtures.mts'),
          load('packages/db/src/importer/index.ts'),
        ]);
        const target = legacy.localDatabaseTarget({ mongoPort: port, testInstance: randomBytes(6).toString('hex') });
        const source = legacy.createTargetClient(target);
        // Cleanup is reversed: databases are dropped before this test-owned connection closes.
        cleanup(() => source.close());
        cleanup(() => source.db(target.private).dropDatabase());
        cleanup(() => source.db(target.structured).dropDatabase());
        await legacy.applyMigrations(source, target, legacy.loadMigrations());
        const owner = { ...fixtures.githubParticipant('Imported-Synthetic-Solver'), _id: randomUUID() };
        const history = fixtures.problemWithVersion(owner, { problemNo: 77 });
        const exact = fixtures.exactVersion(history.version);
        history.problem.currentVersionId = exact._id;
        targetId = history.problem._id;
        versionId = exact._id;
        const db = source.db(target.structured);
        await db.collection('participants').insertOne(owner);
        await db.collection('problems').insertOne(history.problem);
        await db.collection('problem_versions').insertMany([history.version, exact]);
        sourceSnapshot = async () =>
          Promise.all(
            [target.structured, target.private].map(async (name) => {
              const database = source.db(name);
              const names = (await database.listCollections({}, { nameOnly: true }).toArray())
                .map((c: any) => c.name)
                .sort();
              return Promise.all(
                names.map(async (name: string) => [
                  name,
                  await database.collection(name).find().sort({ _id: 1 }).toArray(),
                ])
              );
            })
          );
        original = await sourceSnapshot();
        const options = { source: { client: source, structured: target.structured, private: target.private }, store };
        const dry = await importer.importLegacy({ ...options, dryRun: true });
        assert.deepEqual(dry.blocking, []);
        assert.equal(dry.dryRun, true);
        assert.equal(await server.launchCollection(store, 'targets').countDocuments(), 0);
        assert.equal(await server.launchCollection(store, 'import_records').countDocuments(), 0);
        const written = await importer.importLegacy({ ...options, dryRun: false });
        assert.deepEqual(written.blocking, []);
        assert.equal(written.complete, true);
        const again = await importer.importLegacy({ ...options, dryRun: false });
        assert.deepEqual([again.complete, again.written.records, again.written.summaries], [true, 0, 0]);
        assert.deepEqual(await sourceSnapshot(), original);
      },
    }
  );
});

test('installed numbered recovery keeps its folder, bypasses guest setup and never probes a sibling plan', {
  timeout: 180000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const guest = await recoveryClient(f, undefined, 0, true, false, '-bare', false, true);
      const args = ['run', 'CH-1', '--fresh', '--provider', 'openai', '--slot', '2'];
      assert.match(await guest.run(args, { code: EXIT.setup }), /Sign in with ch login to use numbered slots/);
      assert.equal(await new LaunchAccounts(launchAccountFile(guest.env)).guestState(), null);
      assert.deepEqual(await guest.audits(), []);

      const permission = { participantId: f.account.participant.id, maxSlots: 2 };
      f.store.access = { prelaunch: false, signupsPaused: false, parallelRunOwner: permission };
      await f.restart();
      const fixture = f.server.launchFixtures();
      await f.server.launchTransaction(f.store, async (session: unknown) => {
        await f.server.insertLaunch(f.store, 'targets', fixture.targets, session);
        await f.server.insertLaunch(f.store, 'target_versions', fixture.target_versions, session);
      });
      const client = await recoveryClient(f);
      const output = await client.run(args);
      assert.match(output, /Started in slot 2/);
      assert.doesNotMatch(output, /ch check runs it/);
      const [entry] = await client.invocations();
      assert.equal(entry!.workflow!.archive, 'complete');
      const folder = entry!.workspace!.path;
      const before = await client.audits();
      permission.maxSlots = 1;
      assert.match(await client.run(['close', '--slot', '2']), /no open attempt in slot 2/);
      const empty = await client.run(['resume', '--slot', '3']);
      assert.match(empty, /Nothing to resume in slot 3/);
      assert.doesNotMatch(empty, /Start with .* go/);
      assert.match(await client.run(['check'], { code: EXIT.setup }), /no default-slot plan/);
      const statement = path.join(folder, 'target.md');
      const original = await fs.readFile(statement);
      await fs.unlink(statement);
      await client.run(['sync']);
      await assert.rejects(fs.access(statement), { code: 'ENOENT' });
      const locks = path.join(path.dirname(launchJournalRoot(client.env)), 'results-locks');
      const release = await acquirePathLock(locks, folder);
      const restore = ['sync', '--path', folder];
      try {
        const busy = await client.run(restore, { code: EXIT.setup });
        assert.match(busy, /Another command is writing this results folder/);
        assert.match(busy, /sync --path /);
        assert.doesNotMatch(busy, /\bch sync\b(?! --path )/);
      } finally {
        await release();
      }
      await client.run(restore);
      assert.deepEqual(await fs.readFile(statement), original);
      assert.deepEqual(await client.audits(), before);
    },
    { wallClock: true, inventory: 0 }
  );
});

test('installed numbered recovery exports a failed first write after slot reuse, with no fallback', {
  timeout: 180000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const parallelRunOwner = { participantId: f.account.participant.id, maxSlots: 2 };
      f.store.access = { prelaunch: false, signupsPaused: false, parallelRunOwner };
      await f.restart();
      const fixture = f.server.launchFixtures();
      await f.server.launchTransaction(f.store, async (session: unknown) => {
        await f.server.insertLaunch(f.store, 'targets', fixture.targets, session);
        await f.server.insertLaunch(f.store, 'target_versions', fixture.target_versions, session);
      });
      const client = await recoveryClient(f);
      const args = ['run', 'CH-1', '--fresh', '--provider', 'openai', '--slot', '2', '--yes'];
      const failed = await client.run(args, {
        during: async (_child, signal) => {
          while (!signal.aborted) {
            const run = await f.collection('runs').findOne({});
            if (run) {
              // The attempt has started. Block just its first export and damage the index before the final update.
              await fs.writeFile(path.join(client.cwd, resultsFolderName(1, run._id)), 'occupied', { flag: 'wx' });
              await fs.appendFile(noveltyIndexFile(client.env), 'damaged index row\n', { mode: 0o600 });
              return;
            }
            await delay(20, undefined, { signal });
          }
        },
      });
      const [first] = await client.invocations();
      const id = first!.workflow!.id;
      assert.equal(first!.workflow!.archive, 'complete');
      assert.equal(first!.workspace, null);
      assert.equal(first!.destination, null);
      assert.ok(failed.includes('sync --path <directory> --attempt ' + id), failed);
      assert.match(failed, /index could not be updated .*cannot be read/);
      assert.doesNotMatch(failed, /\bsync\b(?! --path )/i);
      await client.run(['sync']);
      await client.run(args);
      const second = (await client.invocations()).at(-1)!;
      const sibling = second.workspace!.path;
      assert.notEqual(second.workflow!.id, id);
      const before = await client.audits();
      const copy = path.join(client.cwd, 'old results');
      const sync = (folder: string, attempt: string) => ['sync', '--path', folder, '--attempt', attempt];
      assert.match(await client.run(sync(copy, randomUUID()), { code: EXIT.setup }), /from this account/);
      await assert.rejects(fs.access(copy), { code: 'ENOENT' });
      assert.match(await client.run(sync(sibling, id), { code: EXIT.setup }), /different attempt/);
      // A real run still owns its recorded location even if the folder and its manifest disappear.
      await fs.rename(sibling, sibling + '.away');
      assert.match(await client.run(sync(sibling, id), { code: EXIT.setup }), /different attempt/);
      await assert.rejects(fs.access(sibling), { code: 'ENOENT' });
      // A parent symlink names the same missing folder, both with an exact selector and without one.
      const alias = path.join(f.scratch, 'parent\talias');
      await fs.symlink(path.dirname(sibling), alias, 'dir');
      const aliasFolder = path.join(alias, path.basename(sibling));
      // The neighboring folder tells us how this volume treats case while the destination is absent.
      const upper = path.join(alias, path.basename(sibling).toUpperCase());
      assert.notEqual(upper, aliasFolder);
      if (
        await fs.stat(sibling + '.AWAY').then(
          () => true,
          (error) => {
            assert.equal(error.code, 'ENOENT');
            return false;
          }
        )
      ) {
        assert.match(await client.run(sync(upper, id), { code: EXIT.setup }), /different attempt/);
      } else {
        await client.run(sync(upper, id));
        assert.equal(await resultsFolderWorkflow(upper), id);
      }
      await assert.rejects(fs.access(sibling), { code: 'ENOENT' });
      assert.match(await client.run(sync(aliasFolder, id), { code: EXIT.setup }), /different attempt/);
      await assert.rejects(fs.access(sibling), { code: 'ENOENT' });
      await client.run(['sync', '--path', aliasFolder]);
      assert.equal(await resultsFolderWorkflow(sibling), second.workflow!.id);
      // A busy retry must not change the tab in the alias to a space and select another directory.
      const locks = path.join(path.dirname(launchJournalRoot(client.env)), 'results-locks');
      const release = await acquirePathLock(locks, sibling);
      try {
        const busy = await client.run(['sync', '--path', aliasFolder], { code: EXIT.setup });
        assert.match(busy, /sync --path <recorded-directory> to retry this folder/);
        assert.doesNotMatch(busy, /parent alias/);
      } finally {
        await release();
      }
      await client.run(sync(copy, id));
      assert.equal(await resultsFolderWorkflow(copy), id);
      assert.equal((await client.invocations())[0]!.workspace, null);
      await client.run([...sync(copy, id), '--relocate']);
      assert.equal((await client.invocations())[0]!.workspace!.path, copy);
      assert.equal(await resultsFolderWorkflow(sibling), second.workflow!.id);
      assert.deepEqual(await client.audits(), before);
    },
    { wallClock: true, inventory: 0 }
  );
});

test('installed interruption releases the worker and resume continues the same invocation', {
  timeout: 180000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      const hanging = packagedScenario() as Record<string, any>;
      hanging.launchRoles.scout = { mode: 'hang' };
      await client.scenario(hanging);
      let interrupted = false;
      await client.run(['go'], {
        code: 130,
        during: async (child, signal) => {
          while (!signal.aborted) {
            if ((await client.audits()).some((event) => event.kind === 'dispatch' && !modelAccessProbe(event))) {
              interrupted = true;
              child.kill('SIGINT');
              return;
            }
            await delay(20, undefined, { signal });
          }
        },
      });
      assert(interrupted, 'the signal is sent only after a real synthetic provider dispatch');
      const before = (await client.invocations()).at(-1)!;
      assert.equal(before.workflow!.lease, null);
      await client.scenario(packagedScenario());
      assert.match(await client.run(['resume']), ended);
      const entries = await client.invocations();
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.invocationId, before.invocationId);
      assert.equal(entries[0]!.workflow!.status, 'completed');
      assert(entries[0]!.workflow!.cycles.consumed >= before.workflow!.cycles.consumed);
    },
    { wallClock: true }
  );
});

test('installed session expiry retains the running provider output for login and resume', {
  timeout: 180000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      const scenario = packagedScenario() as Record<string, any>;
      scenario.launchRoles.scout.delayAfterDispatchMs = 2000;
      await client.scenario(scenario);
      let expired = false;
      const output = await client.run(['go'], {
        code: 3,
        during: async (_child, signal) => {
          while (!signal.aborted) {
            if ((await client.audits()).some((event) => event.kind === 'dispatch' && !modelAccessProbe(event))) {
              await f.collection('sessions').updateMany({}, [{ $set: { validUntil: { $add: ['$lastUsedAt', 1] } } }]);
              f.advance(1000);
              expired = true;
              return;
            }
            await delay(20, undefined, { signal });
          }
        },
      });
      assert(expired);
      assert.match(
        output,
        /Your sign-in ended\. Finished provider work is saved on this machine\. Run ch login, then ch resume/
      );
      const before = (await client.invocations()).at(-1)!;
      assert.equal(before.executions.length, 1);
      assert.deepEqual([before.executions[0]!.state, before.executions[0]!.delivered], ['returned', null]);
      assert.equal((await client.audits()).filter((event) => event.kind === 'dispatch').length, 1);
      // The old worker's lease lapses on the disposable server's clock; no real sleep or owner state is used.
      f.advance(100000);
      await client.run(['login']);
      assert.match(await client.run(['resume']), ended);
      const after = (await client.invocations()).at(-1)!;
      assert.equal(after.invocationId, before.invocationId);
      assert.equal(
        after.executions.find((execution) => execution.clientExecutionId === before.executions[0]!.clientExecutionId)!
          .delivered,
        'complete'
      );
      assert.equal(await f.collection('executions').countDocuments({ role: 'scout' }), 1);
      assert.equal((await client.audits()).filter((event) => event.kind === 'dispatch').length, 7);
    },
    { wallClock: true }
  );
});

test('installed resolver retries one confirmed local stop, then offers withdrawal', { timeout: 180000 }, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      const scenario = packagedScenario() as Record<string, any>;
      scenario.launchRoles.target_resolution = { mode: 'disconnect' };
      await client.scenario(scenario);
      await client.run(['target'], {
        answers: [
          ['Describe the problem you want to attempt', 'Synthetic exact target for the retry check.\x04'],
          ['Run the route check before this attempt works?', '\r'],
          ['The resolver failed. How do you want to continue?', '\r'],
        ],
      });
      const before = (await client.invocations()).at(-1)!;
      assert.equal(before.executions.length, 2);
      const tasks = await f
        .collection('task_operations')
        .find({ workflowId: before.workflow!.id })
        .sort({ attempt: 1 })
        .toArray();
      assert.deepEqual(
        tasks.map((task: { attempt: number; state: string }) => [task.attempt, task.state]),
        [
          [1, 'failed'],
          [2, 'failed'],
        ]
      );
      assert.equal(tasks[1]!.retryOfTaskId, tasks[0]!._id);
      assert.equal(tasks[0]!.input.artifact.sha256, tasks[1]!.input.artifact.sha256);
      assert.equal((await client.audits()).filter((event) => event.kind === 'dispatch').length, 2);
      assert.match(
        await client.run(['resume'], {
          answers: [['The resolver failed. How do you want to continue?', '\x1b[B\x1b[B\r']],
        }),
        /Attempt closed/
      );
      assert.equal((await client.invocations()).at(-1)!.workflow!.status, 'closed');
      assert.equal((await client.audits()).filter((event) => event.kind === 'dispatch').length, 2);
    },
    { wallClock: true }
  );
});

test('installed crash recovery explicitly closes an uncertain dispatch without repeating it', {
  timeout: 180000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      const scenario = packagedScenario() as Record<string, any>;
      scenario.launchRoles.scout = { mode: 'hang' };
      await client.scenario(scenario);
      let crashed = false;
      await client.run(['go'], {
        code: null,
        during: async (child, signal) => {
          while (!signal.aborted) {
            const events = await client.audits();
            if (events.some((event) => event.kind === 'dispatch')) {
              const harness = events.findLast(
                (event) =>
                  event.kind === 'launch' &&
                  event.provider === 'codex' &&
                  event.args[0] === 'app-server' &&
                  !event.args.includes('--help')
              )!;
              assert(harness && Number.isSafeInteger(harness.pid));
              assert(!path.relative(f.scratch, harness.cwd).startsWith('..'));
              const cmdline = await fs.readFile(`/proc/${harness.pid}/cmdline`, 'utf8');
              assert(cmdline.includes(path.join(f.scratch, 'native', 'codex')));
              // Freeze only this test's CLI before ending its synthetic child, so no receipt can be written.
              assert(child.kill('SIGSTOP'));
              try {
                process.kill(harness.pid, 'SIGKILL');
              } finally {
                child.kill('SIGKILL');
              }
              crashed = true;
              return;
            }
            await delay(20, undefined, { signal });
          }
        },
      });
      assert(crashed);
      const before = (await client.invocations()).at(-1)!;
      assert.equal(before.executions.length, 1);
      assert.equal(before.executions[0]!.state, 'started');
      f.advance(100000);
      const closed = await client.run(['resume'], { answers: [['Continue this attempt?', '\x1b[B\x1b[B\r']] });
      assert.match(closed, /may still be running or may have been billed/);
      assert.match(closed, /Attempt closed/);
      const after = (await client.invocations()).at(-1)!;
      assert.equal(after.invocationId, before.invocationId);
      assert.equal(after.workflow!.status, 'closed');
      assert.equal((await client.audits()).filter((event) => event.kind === 'dispatch').length, 1);
      const execution = await f.collection('executions').findOne({ _id: before.executions[0]!.dispatch!.executionId });
      assert.equal(execution!.settlement.lateReceiptEvidenceOnly, true);
    },
    { wallClock: true }
  );
});

test('installed CLI / Fastify / isolated Mongo: login and setup in a terminal, go, run --fresh, resume', {
  timeout: 300000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const home = path.join(f.scratch, 'home'),
        cwd = path.join(f.scratch, 'outside checkout'),
        bin = path.join(f.scratch, 'native');
      for (const directory of [home, cwd, bin]) await fs.mkdir(directory, { mode: 0o700 });
      // Both providers' synthetic executables, with one answer per role.
      await fs.writeFile(path.join(bin, 'scenario.json'), JSON.stringify(packagedScenario()));
      await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}');
      await fs.copyFile(path.join(ROOT, 'test/fixtures/research-output.mjs'), path.join(bin, 'research-output.mjs'));
      for (const name of ['codex', 'claude']) {
        await fs.copyFile(path.join(ROOT, 'test/fixtures/native-provider.mjs'), path.join(bin, name));
        await fs.chmod(path.join(bin, name), 0o700);
      }
      const env = {
        PATH: tools.searchPath(bin, layout.binDir),
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, 'config'),
        XDG_STATE_HOME: path.join(home, 'state'),
        XDG_CACHE_HOME: path.join(home, 'cache'),
        XDG_DATA_HOME: path.join(home, 'data'),
        TERM: 'xterm',
        NO_COLOR: '1',
        NODE_OPTIONS: `--import ${JSON.stringify(path.join(ROOT, 'test/helpers/installed-api.mts'))}`,
        CH_TEST_BACKEND_PORT: String(f.port),
        CH_TEST_NETWORK_MARKER: path.join(f.scratch, 'network-denied.log'),
      };
      const audits = async () =>
        (await fs.readFile(path.join(bin, 'audit.ndjson'), 'utf8').catch(() => ''))
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { kind: string });
      const dispatches = async () => (await audits()).filter((row) => row.kind === 'dispatch').length;
      // Nothing runs before login.
      assert.match(await installed(['go'], cwd, env, { code: 3 }), /Run ch login to begin\./);
      // Outside a terminal, login saves the receipt and points at setup.
      const login = await installed(['login'], cwd, env);
      assert.match(login, /LOCAL DEVELOPMENT — not a GitHub session/);
      assert.match(login, /Run ch setup in an interactive terminal/);
      assert.match(await installed(['go'], cwd, env, { code: 3 }), /Run ch setup to acknowledge/);
      // Setup in a real terminal: the go-v2 notice, and the service's defaults kept (both providers on their
      // subscription routes, OpenAI the default).
      const yes = '\x1b[D\r';
      const setup = await installed(['setup'], cwd, env, {
        answers: [
          ['Contribute under this policy?', yes],
          // The registries, each with the stored selection preselected: enter keeps it.
          ['Which providers do you want to use', '\r'],
          ['Where should we look by default', '\r'],
          ['Which provider should be the default', '\r'],
        ],
      });
      assert.match(setup.replace(/\s+/g, ' '), /public by default/);
      assert.match(setup, /Setup saved/);
      const accounts = new LaunchAccounts(launchAccountFile(env));
      const account = (await accounts.active())!;
      assert.equal(account.disclosures.contribution, LAUNCH_CONTRIBUTION_VERSION);
      assert.deepEqual(account.settings.preferences.providers, [
        { provider: 'openai', mode: 'subscription' },
        { provider: 'anthropic', mode: 'subscription' },
      ]);
      assert.deepEqual(
        [account.settings.preferences.defaultProvider, account.settings.preferences.solverSeed],
        ['openai', 'on']
      );
      // The whole attempt, from the installed command: scout, screen, preparation, two solves, two critiques.
      const go = await installed(['go'], cwd, env);
      assert.match(go, /Scouted 1 candidate\nScreening 1 candidate…\n/);
      assert.match(go, /Selected CH-(\d+) · candidate 1 of 1\nCH-\1 · .+\n(?:.+\n)*?Status: /);
      const solving = /\nSolving…\n((?:Solving · [^\n]+\n)+)Solver finished\n/u.exec(go);
      assert.ok(solving, go);
      const lines = solving[1]!.trimEnd().split('\n');
      for (const [provider, activity] of [
        ['OpenAI', '1 search'],
        ['Anthropic', '1 command'],
      ] as const) {
        const states = lines
          .filter((line) => line.startsWith(`Solving · ${provider}: `))
          .map((line) => line.slice(`Solving · ${provider}: `.length));
        assert.equal(states[0], 'working', provider);
        assert.equal(states.at(-1), 'returned', provider);
        // Noninteractive updates are throttled; this command cannot run for five minutes.
        assert.ok(states.length <= 3, states.join('\n'));
        assert.ok(
          states.slice(1, -1).every((state) => state === `working · ${activity}`),
          states.join('\n')
        );
      }
      assert.ok(
        lines.every((line) => /^Solving · (OpenAI|Anthropic): /.test(line)),
        go
      );
      assert.match(go, ended);
      assert.doesNotMatch(go, /tokens:|running…/);
      assert(!/Contribute under|Keep about \$30/.test(go), 'a start repeats no notice');
      // Both packaged native solves charged the disposable fixture's shared ledger.
      const registry = path.join(home, 'scratch-reservations');
      assert.ok((await fs.stat(path.join(registry, 'account.json'))).isFile());
      assert.deepEqual(
        (await fs.readdir(registry)).filter((name) => name.endsWith('.grant')),
        []
      );
      assert.equal(await dispatches(), 7);
      // R6: the packaged client's own `submit` server ran for every execution (it is a file of the package,
      // started by the harness), and recorded one accepted submission each.
      const logs = (await fs.readdir(path.join(home, 'state'), { recursive: true })).filter((file) =>
        file.endsWith('submissions.ndjson')
      );
      assert.equal(logs.length, 7);
      for (const log of logs)
        assert.deepEqual(
          (await fs.readFile(path.join(home, 'state', log), 'utf8'))
            .trim()
            .split('\n')
            .map((line) => [JSON.parse(line).accepted, JSON.parse(line).output]),
          [[true, true]]
        );
      const journal = async () => (await new LaunchJournal(launchJournalRoot(env)).load(account.accountId)).invocations;
      const first = (await journal()).at(-1)!;
      assert.deepEqual([first.command, first.workflow!.status], ['go', 'completed']);
      // A finished attempt is resumed without a provider call.
      assert.match(await installed(['resume'], cwd, env), ended);
      assert.equal(await dispatches(), 7);
      // A fresh attempt on the same catalog target, by its number.
      const number = /\nCH-(\d+) · /.exec(go)![1]!;
      // With the go-v2.59 pin, the fresh attempt adds an idea that the next ordinary run can use.
      const idea = 'Try descending induction on the support.';
      const legacy = String(researchContractRevision) === 'go-v2.58';
      const rerun = await installed(['run', `CH-${number}`, '--fresh', ...(legacy ? [] : ['--hint', idea])], cwd, env);
      assert.match(rerun, ended);
      const second = (await journal()).at(-1)!;
      assert.deepEqual(
        [second.command, (second.startRequest as { fresh: boolean }).fresh, second.workflow!.selection!.targetId],
        ['run', true, first.workflow!.selection!.targetId]
      );
      assert((await dispatches()) > 7);
      // The ordinary run continues from both earlier attempts; --fresh gave its solvers none of them.
      const continuations = async (entry: typeof first, previous: unknown[] = []) => {
        const solving = new Set(entry.workflow!.tasks.filter((task) => task.role === 'solve').map((task) => task.id));
        const files = await fs.readdir(path.join(home, 'state'), { recursive: true });
        return Promise.all(
          entry.executions
            .filter((execution) => solving.has(execution.taskId))
            .map(async (execution) => {
              const file = files.find((file) =>
                file.endsWith(path.join(execution.clientExecutionId, 'prepared.json'))
              )!;
              const request = JSON.parse(await fs.readFile(path.join(home, 'state', file), 'utf8')).request;
              const lines = request.user.split('\n');
              const hints = lines.findIndex((line: string) => line.startsWith('Human suggestions from earlier runs'));
              assert.deepEqual(hints < 0 ? [] : JSON.parse(lines[hints + 1]), previous);
              return JSON.parse(lines[lines.indexOf(inheritedResearchHeader) + 1]);
            })
        );
      };
      const freshInputs = await continuations(second);
      assert.equal(freshInputs.length, 2);
      for (const input of freshInputs)
        assert.deepEqual([input.fresh, input.findings, input.results, input.filesNotSupplied], [true, [], [], []]);
      const freshRun = await f.collection('runs').findOne({ _id: second.workflow!.runId });
      assert.deepEqual(freshRun!.inputs, { findingIds: [], resultIds: [], artifactIds: [] });
      const earlier = await f
        .collection('findings')
        .find({ runId: { $in: [first.workflow!.runId, second.workflow!.runId] } })
        .toArray();
      assert.equal(earlier.length, 4);
      const continuedOutput = await installed(['run', `CH-${number}`], cwd, env);
      assert.match(
        continuedOutput,
        legacy ? /The solvers receive eligible earlier findings/ : /The solvers use as much earlier work as fits/
      );
      assert.match(continuedOutput, ended);
      const continued = (await journal()).at(-1)!;
      const continuedRun = await f.collection('runs').findOne({ _id: continued.workflow!.runId });
      const expectedFindings = earlier.map((finding: { _id: string }) => finding._id).sort();
      assert.deepEqual([...continuedRun!.inputs.findingIds].sort(), expectedFindings);
      assert.equal(continuedRun!.hinted, undefined);
      assert.doesNotMatch(continuedOutput, /Hinted: yes/);
      const continuedInputs = await continuations(
        continued,
        legacy
          ? []
          : [
              {
                runId: second.workflow!.runId,
                runNumber: freshRun!.runNumber,
                hint: { text: idea, file: null },
                fileTruncated: false,
              },
            ]
      );
      assert.equal(continuedInputs.length, 2);
      for (const input of continuedInputs) {
        assert.equal(input.fresh, false);
        assert.deepEqual(input.findings.map((finding: { id: string }) => finding.id).sort(), expectedFindings);
        for (const finding of earlier)
          assert(input.findings.some((supplied: { statement: string }) => supplied.statement === finding.statement));
      }
      // A supported claim with a weaker target match is displayed as a claim, never established standing.
      const weakerScenario = packagedScenario() as Record<string, any>;
      weakerScenario.launchRoles.compact_solve.research.result.outcome = 'standard_met';
      weakerScenario.launchRoles.inline_solve.research.result.outcome = 'standard_met';
      weakerScenario.launchRoles.critique.research.targetMatch = 'weaker';
      weakerScenario.launchRoles.critique.research.targetMatchNote = 'Synthetic weaker statement only.';
      await fs.writeFile(path.join(bin, 'scenario.json'), JSON.stringify(weakerScenario));
      const weaker = await installed(['run', `CH-${number}`], cwd, env);
      assert.match(weaker, /Claimed solved as stated, not confirmed — review: supports, target match: weaker/);
      const weakerRun = (await journal()).at(-1)!;
      assert.equal(weakerRun.workflow!.results.length, 2);
      assert(
        weakerRun.workflow!.results.every(
          (result) => result.outcome === 'standard_met' && result.targetMatch === 'weaker'
        )
      );
      const summary = await f.collection('target_summaries').findOne({ targetId: first.workflow!.selection!.targetId });
      assert.equal(summary!.claimedOutcome, 'standard_met');
      assert.notEqual(summary!.standingOutcome, 'standard_met');
      // The first screen fails definitely, then the other provider screens the same retained candidate.
      const retryScenario = packagedScenario() as Record<string, any>;
      retryScenario.launchRoles.novelty.cases = [{ provider: 'openai', scenario: { mode: 'rate' } }];
      await fs.writeFile(path.join(bin, 'scenario.json'), JSON.stringify(retryScenario));
      assert.match(await installed(['go'], cwd, env), ended);
      const rescreened = (await journal()).at(-1)!.workflow!;
      const screens = rescreened.tasks.filter((task) => task.role === 'novelty');
      assert.deepEqual(
        screens.map((task) => task.state),
        ['failed', 'returned']
      );
      assert.equal(rescreened.tasks.filter((task) => task.role === 'scout').length, 1);
      const screenTasks = await Promise.all(
        screens.map((task) => f.collection('task_operations').findOne({ _id: task.id }))
      );
      assert.deepEqual(
        screenTasks.map((task) => task!.profile.model.provider),
        ['openai', 'anthropic']
      );
      assert.equal(screenTasks[0]!.targetVersionId, screenTasks[1]!.targetVersionId);
      assert.equal(rescreened.cycles.consumed, 1);
      // Three ranked targets: both screens on each of the first two fail; the third proceeds, with no scout repeated.
      // #157: the GO ranks a menu of exactly three seed inventory parts, picked in part order.
      await f.collection('inventory').deleteMany({});
      await addInventory(f, [101, 102, 103], 'Mathematics');
      const ranked = packagedScenario() as Record<string, any>;
      const rankedOutput = rankedScout(3);
      ranked.launchRoles.scout = { research: rankedOutput, submissions: [rankedOutput] };
      ranked.launchRoles.novelty.cases = [101, 102].map((n) => ({
        includes: inventoryTitle(n),
        scenario: { mode: 'rate' },
      }));
      await fs.writeFile(path.join(bin, 'scenario.json'), JSON.stringify(ranked));
      const later = await installed(['go'], cwd, env);
      assert.match(later, /Scouted 3 candidates\n/);
      assert.match(later, ended);
      const handed = (await journal()).at(-1)!.workflow!;
      assert.equal(handed.tasks.filter((task) => task.role === 'scout').length, 1);
      assert.deepEqual(
        handed.tasks.filter((task) => task.role === 'novelty').map((task) => task.state),
        ['failed', 'failed', 'failed', 'failed', 'returned']
      );
      assert.equal(handed.cycles.consumed, 1);
      const titles = [101, 102, 103].map(inventoryTitle);
      assert.equal(await f.collection('targets').countDocuments({ title: { $in: titles } }), 3);
      assert.equal(handed.ranked!.candidates[2]!.targetId, handed.selection!.targetId);
      // #67 H03: the installed `sync` writes the results folder, and no connection other than the backend was
      // attempted.
      assert.match(await installed(['sync'], cwd, env), /Results path:/);
      await assert.rejects(fs.access(env.CH_TEST_NETWORK_MARKER), { code: 'ENOENT' });
      assert.match(await installed(['logout'], cwd, env), /Local development receipt removed\./);
      // The installed CLI reads real time, so the service's clock runs with it.
    },
    { wallClock: true }
  );
});

test('installed standing-record setup, hard Lean admission, interrupted target recovery and selected run', {
  timeout: 240_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      const participant = () => f.collection('participants').findOne({ _id: f.account.participant.id });
      assert.deepEqual((await participant()).workTypes, ['open_problem']);
      for (const type of [breakRecordWorkType, 'unsupported'])
        assert.match(await client.run(['go', '--work-type', type], { code: 2 }), /available work type/);
      assert.deepEqual(withoutHarnessProbes(await client.audits()), []);
      const { activatePublication } = await import(
        pathToFileURL(path.join(f.server.root, 'scripts/policies-publish.mts')).href
      );
      await activatePublication(
        f.store,
        {
          revision: 'installed-standing-record',
          breakRecord: true,
          refuteClaim: true,
          frontier: f.routes.map((route) => ({
            model: {
              ...route,
              modelId: `synthetic-${route.provider}`,
              effort: 'high',
              capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
            },
            thinking: 'provider_default',
            computation: f.server.defaultLaunchComputation(),
          })),
        },
        f.account.participant.id,
        1
      );
      const setup = (answer: string) =>
        client.run(['setup'], {
          answers: [
            ['Which providers do you want to use', '\r'],
            ['Work type to research', answer],
            ['Where should we look by default', '\r'],
            ['Which provider should be the default', '\r'],
          ],
        });
      // #157: one work type, Open problem first, then by label (Open, Break, Refute), starting from the stored one.
      assert.match(await setup('\x1b[B\r'), /Break a standing record/);
      assert.deepEqual((await participant()).workTypes, [breakRecordWorkType]);
      await setup('\r');
      const kept = await participant();
      assert.deepEqual(kept.workTypes, [breakRecordWorkType]);
      // #157: setup no longer asks where go looks, whichever work type is chosen.
      assert.doesNotMatch(await setup('\x1b[A\r'), /Where go looks for open problems/);
      assert.deepEqual((await participant()).workTypes, ['open_problem']);
      await setup('\x1b[B\r');
      const before = await participant();
      assert.deepEqual(before.workTypes, [breakRecordWorkType]);
      await client.run(['setup'], {
        code: 130,
        answers: [
          ['Which providers do you want to use', '\r'],
          ['Work type to research', '\x1b[A\r'],
          ['Where should we look by default', '\x03'],
        ],
      });
      assert.equal((await participant()).settingsRevision, before.settingsRevision);

      const checkedAt = new Date().toISOString();
      const original = recordCandidate(checkedAt);
      const source = {
        ...original.standingRecord.baseline.source,
        url: 'https://example.org/installed-standing-record',
        sourceId: null,
      };
      const candidate = {
        ...original,
        sources: [source],
        canonicalSourceIds: [],
        documentedStatus: { ...original.documentedStatus, sources: [source] },
        standingRecord: {
          ...original.standingRecord,
          baseline: { ...original.standingRecord.baseline, source },
        },
      };
      const samples = outputFixtures();
      const value = { numerator: '12', denominator: '1' };
      const witness = 'On Fin 8 the polynomial values are 20,16,14,14,16,20,26,34. Each is at least 12.\n';
      const proposalPrompt = '"standingRecordProposal"';
      const scenario = (decisive: boolean, screened: boolean) => {
        const current = packagedScenario() as { launchRoles: Record<string, any> };
        const answer = (role: string, research: unknown) => {
          current.launchRoles[role] = { ...current.launchRoles[role], research, submissions: [research] };
        };
        const candidates = screened
          ? [candidate]
          : [
              { ...candidate, statement: 'A separate proposal classified unsuitable for Lean.', leanEligible: false },
              candidate,
            ];
        answer('scout', { ...samples.scout, outcome: { kind: 'candidates', candidates } });
        // #157: a standing record is described with `ch target`; the resolver states it exactly.
        answer('target_resolution', {
          ...samples.target_resolution,
          outcome: 'resolved',
          candidate: { ...candidate, difficulty: null, selectionRating: null },
        });
        answer(
          'novelty',
          recordScreenOutput(candidate, { targetVersionId: '{targetVersionId}', candidateSha256: null }, checkedAt)
        );
        const proposal = recordScreenOutput(
          candidate,
          { targetVersionId: null, candidateSha256: '{recordCandidateSha256}' },
          checkedAt,
          screened
        );
        current.launchRoles.novelty.cases = [
          { includes: proposalPrompt, scenario: { research: proposal, submissions: [proposal] } },
        ];
        for (const role of ['compact_solve', 'inline_solve']) {
          const lane = current.launchRoles[role];
          for (const command of [...lane.bashCommands, ...lane.execCommands])
            if (command.write === 'notes.txt') command.writeText = witness;
          answer(role, {
            ...lane.research,
            result: {
              ...lane.research.result,
              outcome: decisive ? 'standard_met' : 'partial',
              claimKind: 'record_improvement',
              claim: '12 is a universal lower bound for the same Fin 8 polynomial.',
              scope: { coverage: 'full', description: candidate.assumptions, assumptions: [] },
              standingRecordResult: {
                value,
                witness: 'The captured notes enumerate and check all eight values.',
                leanPlan: recordLeanPlan,
                evidencePaths: ['notes.txt'],
              },
            },
          });
        }
        answer('critique', {
          ...current.launchRoles.critique.research,
          standingRecordReview: {
            value,
            sameScope: true,
            witnessValid: true,
            strictImprovement: true,
            rationale:
              'The captured values are correct across the same scope and establish a strictly higher lower bound.',
          },
        });
        return current;
      };

      // #157: a GO ranks only the seed inventory, which holds open problems: a standing-record GO ends at its start,
      // saying so, and calls no model. A standing record is described with `ch target` instead.
      const recordGo = await client.run(['go', '--work-type', breakRecordWorkType]);
      assert.match(recordGo, /Nothing to research: the selected work type has no seed inventory\./);
      assert.equal((await client.invocations()).at(-1)!.workflow!.closeReason, 'inventory_work_types');
      assert.equal(await f.collection('target_versions').countDocuments({ workType: breakRecordWorkType }), 0);

      // The resolver states it exactly; the screen of the confirmed target is interrupted, and resume finishes it.
      const hanging = scenario(false, true);
      hanging.launchRoles.novelty.mode = 'hang';
      const beforeStart = (await client.audits()).length;
      await client.scenario(hanging);
      let interruptedOnDispatch = false;
      await client.run(['target'], {
        code: 130,
        answers: [
          ['Describe the problem you want to attempt', `${candidate.statement} (${source.title}).\x04`],
          ['Run the route check before this attempt works?', '\r'],
          ['Attempt exactly this target?', '\x1b[B\r'],
        ],
        during: async (child, signal) => {
          while (!signal.aborted) {
            const dispatches = (await client.audits()).slice(beforeStart).filter((event) => event.kind === 'dispatch');
            // The resolver, then the screen.
            if (dispatches.length >= 2) {
              // In a terminal, Ctrl+C reaches the command through its pseudo-terminal.
              interruptedOnDispatch = child.stdin!.write('\x03');
              return;
            }
            await delay(20, undefined, { signal });
          }
        },
      });
      assert.ok(interruptedOnDispatch);
      const interrupted = (await client.invocations()).at(-1)!;
      assert.equal(interrupted.command, 'target');
      await client.scenario(scenario(false, true));
      const resumed = await client.run(['resume']);
      assert.match(resumed, ended);
      assert.match(resumed, /Break a standing record\. Source edition First edition/);
      assert.match(resumed, /Incumbent 10 dimensionless\. The new value must be strictly greater than 10/);
      const recovered = (await client.invocations()).at(-1)!;
      assert.equal(recovered.invocationId, interrupted.invocationId);
      const selection = recovered.workflow!.selection!;
      // The screen assessed the exact candidate the resolver stated, pinned by its digest.
      const pin = selection.candidateSha256;
      assert.match(pin ?? '', /^[0-9a-f]{64}$/);
      // Resume kept the candidate the interrupted screen was pinned to.
      assert.equal(interrupted.workflow!.standingRecordScreen?.candidateSha256, pin);
      const version = await f.collection('target_versions').findOne({ _id: selection.targetVersionId });
      const target = await f.collection('targets').findOne({ _id: selection.targetId });
      assert.deepEqual(version.typeDetails.standingRecord, candidate.standingRecord);
      assert.equal(version.typeDetails.leanEligible, true);
      assert.deepEqual((await participant()).workTypes, kept.workTypes);
      const screenReport = async (workspace: string, expectedDigest: string | null) => {
        const directory = path.join(workspace, 'screen');
        const names = (await fs.readdir(directory)).filter((name) => /^screen-\d+\.json$/u.test(name));
        assert.equal(names.length, 1);
        const file = path.join(directory, names[0]!);
        const bytes = await fs.readFile(file);
        const assessed = standingRecordScreenSchema.parse(JSON.parse(bytes.toString('utf8')).standingRecordScreen);
        assert.equal(assessed.candidateSha256, expectedDigest);
        assert.deepEqual(assessed.baseline, candidate.standingRecord.baseline);
        assert.equal(assessed.leanEligible, true);
        assert.deepEqual(assessed.leanPlan, recordLeanPlan);
        return { file, bytes };
      };
      assert.ok(recovered.workspace?.path);
      const goScreen = await screenReport(recovered.workspace.path, pin);
      const recoveredCalls = (await client.audits()).length;
      await fs.unlink(goScreen.file);
      await client.run(['sync', '--path', recovered.workspace.path]);
      assert.deepEqual(await fs.readFile(goScreen.file), goScreen.bytes);
      assert.equal((await client.audits()).length, recoveredCalls);

      await client.scenario(scenario(true, true));
      const selected = await client.run(['run', `CH-${target.targetNo}`]);
      assert.match(selected, ended);
      assert.match(selected, met);
      const entry = (await client.invocations()).at(-1)!;
      assert.equal(entry.workflow?.selection?.targetVersionId, version._id);
      assert.ok(entry.workspace?.path);
      const witnessPath = path.join(entry.workspace.path, 'files', 'solve-1', 'notes.txt');
      assert.equal(await fs.readFile(witnessPath, 'utf8'), witness);
      const stored = solveOutputSchema.parse(
        JSON.parse(await fs.readFile(path.join(entry.workspace.path, 'results', 'solve-1.json'), 'utf8'))
      );
      assert.equal(stored.targetVersionId, version._id);
      assert.deepEqual(stored.standingRecordResult?.value, value);
      assert.deepEqual(stored.standingRecordResult?.evidencePaths, ['notes.txt']);
      const runScreen = await screenReport(entry.workspace.path, null);
      const calls = (await client.audits()).length;
      await fs.unlink(witnessPath);
      await fs.unlink(runScreen.file);
      await client.run(['sync']);
      assert.equal((await client.audits()).length, calls);
      assert.equal(await fs.readFile(witnessPath, 'utf8'), witness);
      assert.deepEqual(await fs.readFile(runScreen.file), runScreen.bytes);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const attempt = (await index.read())!.find(({ attemptId }) => attemptId === entry.workflow!.id)!;
      assert.equal(attempt.problem.targetVersionId, version._id);
      assert.deepEqual(attempt.problem.standingRecord, candidate.standingRecord);
      assert.equal(attempt.result, 'standard_met');
    },
    { wallClock: true }
  );
});

async function activateRecordPublication(f: LaunchFixture, revision: string) {
  const { activatePublication } = await import(
    pathToFileURL(path.join(f.server.root, 'scripts/policies-publish.mts')).href
  );
  await activatePublication(
    f.store,
    {
      revision,
      breakRecord: true,
      noveltyCheck: true,
      formalize: true,
      publish: true,
      frontier: f.routes.map((route) => ({
        model: {
          ...route,
          modelId: route.provider === 'openai' ? 'gpt-6-astra' : 'claude-sonnet-5-5',
          effort: 'high',
          capabilities: ['retrieval', 'isolated_context', 'structured_output', 'files'],
        },
        thinking: 'provider_default',
        computation: f.server.defaultLaunchComputation(),
      })),
    },
    f.account.participant.id,
    1
  );
}

function postSolveRecordScenario(input: {
  candidate: ReturnType<typeof recordCandidate>;
  checkedAt: string;
  value: string;
  claim: string;
  witness: string;
  plan: typeof recordLeanPlan;
}) {
  const { candidate, checkedAt, claim, witness, plan } = input;
  const value = { numerator: input.value, denominator: '1' };
  const scenario = packagedScenario() as { launchRoles: Record<string, any> };
  const answer = (role: string, research: object) => {
    Object.assign(scenario.launchRoles[role], { research, submissions: [research] });
  };
  const samples = outputFixtures();
  answer('scout', { ...samples.scout, outcome: { kind: 'candidates', candidates: [candidate] } });
  // #157: the target is described with `ch target`; the resolver states it exactly, and the screen assesses that
  // exact candidate, bound by its digest.
  answer('target_resolution', {
    ...samples.target_resolution,
    outcome: 'resolved',
    candidate: { ...candidate, difficulty: null, selectionRating: null },
  });
  const assessed = recordScreenOutput(
    candidate,
    { targetVersionId: null, candidateSha256: '{recordCandidateSha256}' },
    checkedAt
  );
  assessed.standingRecordScreen.leanPlan = plan;
  answer('novelty', assessed);
  for (const role of ['inline_solve', 'compact_solve']) {
    const lane = scenario.launchRoles[role];
    for (const command of [...lane.bashCommands, ...lane.execCommands])
      if (command.write === 'notes.txt') command.writeText = witness;
    answer(role, {
      ...lane.research,
      result: {
        ...lane.research.result,
        outcome: 'standard_met',
        claimKind: 'record_improvement',
        claim,
        scope: { coverage: 'full', description: candidate.assumptions, assumptions: [] },
        standingRecordResult: {
          value,
          witness: 'Use the exact witness archived in notes.txt.',
          leanPlan: plan,
          evidencePaths: ['notes.txt'],
        },
      },
    });
  }
  answer('critique', {
    ...scenario.launchRoles.critique.research,
    standingRecordReview: {
      value,
      sameScope: true,
      witnessValid: true,
      strictImprovement: true,
      rationale: 'The independently reproduced witness meets the exact frozen scope and improves the same metric.',
    },
  });
  return scenario;
}

/**
 * go-v2.42 (VF): a synthetic fidelity review against the catalog problem with a clean checklist. go-v2.52: with its
 * catalog-claim assessment, which only a stronger verdict carries.
 */
function syntheticFidelity(targetVerdict: 'faithful' | 'different' | 'stronger' = 'faithful') {
  const item = { verdict: 'ok', reason: 'Synthetic comparison with the catalog problem.' };
  return {
    targetVerdict,
    targetNote: 'Synthetic fidelity review.',
    catalogClaim:
      targetVerdict === 'stronger'
        ? { follows: true, note: 'Synthetic: the first conjunct is the catalog problem’s claim.' }
        : null,
    checklist: {
      quantifiers: item,
      domainsAndTypes: item,
      hypotheses: item,
      boundsAndConstants: item,
      edgeCases: item,
      junkValues: item,
    },
  };
}

function recordVerificationScenario(input: {
  header: string;
  type: string;
  proof: string;
  summary: string;
  hypotheses: string;
  moduleSyntax: boolean;
}) {
  const { header, type, proof, summary, hypotheses, moduleSyntax } = input;
  const declaration = (moduleSyntax ? 'public ' : '') + 'theorem exactRecordComparison : ' + type + ' := ';
  const writes = [
    { write: 'Main.lean', writeText: header + declaration + proof + '\n' },
    {
      write: 'Verification.lean',
      writeText:
        (moduleSyntax ? 'module\n' : '') + 'import Main\ntheorem restatement : ' + type + ' := exactRecordComparison\n',
    },
  ];
  const scenario = packagedScenario();
  Object.assign(scenario.launchRoles as Record<string, unknown>, {
    verify_statement: publicationPhase('record-statement', {
      kind: 'verify_statement',
      declaration: 'exactRecordComparison',
      relativePath: 'Main.lean',
      source: header + declaration + 'by sorry\n',
    }),
    verify_review: publicationPhase('record-review', {
      kind: 'verify_review',
      verdict: 'matches',
      note:
        'The elaborated type checks the required witness and comparison.\n\nPublication result: ' +
        summary +
        '\nPublication hypotheses: ' +
        hypotheses,
      ...syntheticFidelity(),
    }),
    formalize: {
      ...publicationPhase('record-proof', {
        kind: 'formalize',
        summary: 'Checked exact record comparison fixture.',
        files: writes.map(({ write }) => write),
      }),
      execCommands: writes,
      bashCommands: writes,
    },
  });
  return scenario;
}

let sharedLeanFixture: Promise<string> | undefined;
async function prepareSharedLeanFixture() {
  const source = await fs.realpath(installedLean!);
  if (path.basename(source) === 'lean-toolchains') return source;
  // Accept older fixture paths with a custom basename. Prepare one canonical layout for the suite.
  const parent = await fs.mkdtemp(path.join(scratch, 'lean-fixture-'));
  const root = path.join(parent, 'lean-toolchains');
  const copy = spawnSync('nice', ['-n', '10', 'ionice', '-c3', 'cp', '-a', '--reflink=auto', source, root], {
    timeout: 240000,
  });
  assert.ifError(copy.error);
  assert.equal(copy.status, 0, String(copy.stderr));
  return root;
}

async function installRecordLean(client: Awaited<ReturnType<typeof recoveryClient>>) {
  const fixture = await (sharedLeanFixture ??= prepareSharedLeanFixture());
  const root = verificationToolchainRoot(client.env);
  const link = path.dirname(root);
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(path.dirname(fixture), link, 'dir');
  Object.assign(client.env, { CH_TEST_READONLY_LEAN: fixture });
  return root;
}

async function runRecordVerification(
  t: TestContext,
  client: Awaited<ReturnType<typeof recoveryClient>>,
  accountId: string,
  attemptId: string,
  timeoutMs: number
) {
  return client.run(['verify', attemptId, '--yes'], { timeoutMs }).catch(async (error: unknown) => {
    const root = path.join(path.dirname(launchJournalRoot(client.env)), 'verification', accountId);
    for (const directory of await fs.readdir(root).catch(() => [])) {
      for (const name of [
        'statement-receipt.json',
        'review-receipt.json',
        'proof-1/proof-receipt.json',
        'delivery.json',
      ]) {
        const receipt = await fs.readFile(path.join(root, directory, name), 'utf8').catch(() => null);
        if (receipt) t.diagnostic(name + ' ' + receipt.slice(0, 2400));
      }
    }
    throw error;
  });
}

const coveringLean = process.env.COLDHARVEST_TEST_RECORD_ROOT;
test('installed verify checks the exact historical 86-row covering array and strict comparison', {
  timeout: 24 * 60_000,
  skip: installedLean && coveringLean ? false : 'Set the pinned Lean and historical covering-array fixture roots.',
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const offset = Date.parse('2026-11-01T12:00:00.000Z') - Date.now();
      f.advance(offset);
      await activateRecordPublication(f, 'historical-covering-record');
      const client = await recoveryClient(f, undefined, offset, false, false, '', true);
      // #157: a standing record is described with `ch target`, within the stored work type: setup chooses it.
      await client.run(['setup'], {
        answers: [
          ['Which providers do you want to use', '\r'],
          ['Work type to research', '\x1b[B\r'],
          ['Where should we look by default', '\r'],
          ['Which provider should be the default', '\r'],
        ],
      });
      const checkedAt = '2026-11-01T11:59:00.000Z';
      const candidate = coveringRecordCandidate(checkedAt);
      const git = (...args: string[]) => execFileSync('git', ['-C', coveringLean!, ...args], { encoding: 'utf8' });
      const witness = git('show', coveringRecordCommit + ':CA_86_3_40_3.txt');
      assert.equal(verificationSha256(Buffer.from(witness)), coveringRecordWitnessDigest);
      const certificate = git('show', coveringRecordCommit + ':CA86/Certificate.lean');
      const packedValue = certificate.match(/def packedCertificate : Nat :=\s*(\d+)/u)?.[1];
      assert.ok(packedValue);
      const rows = witness
        .trim()
        .split(/\n/u)
        .map((row) => row.trim().split(/\s+/u).map(Number));
      assert.equal(rows.length, 86);
      assert.ok(rows.every((row) => row.length === 40 && row.every((symbol) => [0, 1, 2].includes(symbol))));
      const packedWitness = rows.flat().reduceRight((value, symbol) => (value << 2n) + BigInt(symbol), 0n);
      assert.equal(BigInt(packedValue), packedWitness);
      await client.scenario(
        postSolveRecordScenario({
          candidate,
          checkedAt,
          value: '86',
          claim: 'The exact array has 86 rows and covers all required tuples at CA(3,40,3).',
          witness,
          plan: coveringRecordLeanPlan,
        })
      );
      // #157: a standing record is described with `ch target`; a GO ranks only open problems.
      const go = await client.run(['target'], {
        answers: [
          ['Describe the problem you want to attempt', `${candidate.statement}\x04`],
          ['Run the route check before this attempt works?', '\r'],
          ['Attempt exactly this target?', '\x1b[B\r'],
        ],
      });
      assert.match(go, met);
      // Keep the attempt historically pinned and verify its retained bytes with a current session.
      f.advance(-offset);
      delete (client.env as NodeJS.ProcessEnv).CH_TEST_HISTORICAL_CLOCK_OFFSET;
      await client.run(['login']);
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId && attempt.resultsPath);
      assert.deepEqual(attempt.problem.standingRecord, candidate.standingRecord);
      const lean = path.join(attempt.resultsPath, 'lean');
      const names = git('ls-tree', '-r', '--name-only', coveringRecordCommit, 'CA86.lean', 'CA86')
        .trim()
        .split('\n')
        .filter((name) => name.endsWith('.lean') && name !== 'CA86/Negative.lean');
      assert.equal(names.length, 44);
      for (const name of names) {
        // The verifier uses its own resource limits and rejects source options.
        // The checked proof terms are the published terms, with two deprecated
        // theorem names updated for the pinned Lean version.
        const published = git('show', coveringRecordCommit + ':' + name);
        const source = published
          .replace(/^set_option (?:maxRecDepth 100000|maxHeartbeats 0)\n/gmu, '')
          .replace('dif_pos h', 'dite_eq_left h')
          .replace('if_pos hj', 'ite_eq_left hj');
        const file = path.join(lean, name);
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await fs.writeFile(file, source, { mode: 0o600 });
      }
      for (const name of ['NOTICE', 'LICENSE'])
        await fs.writeFile(path.join(lean, name), git('show', coveringRecordCommit + ':' + name));
      await installRecordLean(client);
      await client.scenario(
        recordVerificationScenario({
          header: 'import CA86\n',
          type:
            'let array := fun (r : Fin 86) (c : Fin 40) => ' +
            '(⟨((' +
            packedValue +
            ' >>> (2 * (r.val * 40 + c.val))) &&& 3) % 3, Nat.mod_lt _ (by decide)⟩ : Fin 3); ' +
            '(∀ i j l : Fin 40, i < j → j < l → ∀ a b c : Fin 3, ∃ r : Fin 86, ' +
            'array r i = a ∧ array r j = b ∧ array r l = c) ∧ (86 : Nat) < 87',
          proof: '⟨CA86.ca86_covering, by decide⟩',
          summary: 'The exact ternary 40-column array covers every required tuple in 86 rows, fewer than 87.',
          hypotheses: 'none',
          moduleSyntax: false,
        })
      );
      const verified = await runRecordVerification(t, client, account.accountId, attempt.attemptId, 18 * 60_000);
      assert.match(verified, /Model review · /);
      const passed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(passed.status, 'passed');
      assert.equal(passed.resultRevisionId, attempt.eligibleResultId);
      assert.equal(passed.targetVersionId, attempt.problem.targetVersionId);
      assert.equal(passed.toolchain?.lean, 'v' + verificationLeanPin.version);
      assert.equal(passed.checker?.usesNativeDecide, false);
      assert.equal(passed.review?.verdict, 'matches');
      assert.ok(passed.checker?.declarations.some(({ declaration }) => declaration === 'exactRecordComparison'));
      const root = path.join(path.dirname(launchJournalRoot(client.env)), 'verification', account.accountId);
      const directories = await fs.readdir(root);
      assert.equal(directories.length, 1);
      const verifyDirectory = path.join(root, directories[0]!);
      const scope = JSON.parse(await fs.readFile(path.join(verifyDirectory, 'scope.json'), 'utf8'));
      const statement = JSON.parse(await fs.readFile(path.join(verifyDirectory, 'statement-dispatch.json'), 'utf8'));
      assert.equal(scope.informalProof.files[0]?.relativePath, 'notes.txt');
      assert.equal(scope.informalProof.files[0]?.artifact.sha256, coveringRecordWitnessDigest);
      assert.equal(scope.informalProof.files[0]?.source, witness);
      assert.match(statement.request.system, /whole witness/);
      assert.match(statement.request.user, new RegExp(coveringRecordWitnessDigest));
    },
    { wallClock: true }
  );
});

test('installed standing-record novelty and publication retain the exact verified bound and recover the paid draft', {
  timeout: 18 * 60_000,
  skip: installedLean ? false : 'Set COLDHARVEST_TEST_LEAN_ROOT to the pinned Lean fixture.',
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      await activateRecordPublication(f, 'installed-bound-record');
      const replay = path.join(f.scratch, 'bound-novelty-lookups.log');
      const client = await recoveryClient(f, replay, 0, false, false, '', true);
      // #157: a standing record is described with `ch target`, within the stored work type: setup chooses it.
      await client.run(['setup'], {
        answers: [
          ['Which providers do you want to use', '\r'],
          ['Work type to research', '\x1b[B\r'],
          ['Where should we look by default', '\r'],
          ['Which provider should be the default', '\r'],
        ],
      });
      const checkedAt = new Date().toISOString();
      const original = recordCandidate(checkedAt);
      const citation = {
        ...original.standingRecord.baseline.source,
        url: 'https://example.com/record-table',
        sourceId: null,
      };
      const paper = { ...citation, url: 'https://example.com/synthetic', locator: 'Section 2' };
      const candidate = {
        ...original,
        sources: [citation, paper],
        canonicalSourceIds: [],
        documentedStatus: { ...original.documentedStatus, sources: [citation] },
        standingRecord: {
          ...original.standingRecord,
          baseline: { ...original.standingRecord.baseline, source: citation },
        },
      };
      const claim = 'Twelve is a universal lower bound for the same eight inputs.';
      await client.scenario(
        postSolveRecordScenario({
          candidate,
          checkedAt,
          value: '12',
          claim,
          witness: 'The polynomial values are 20,16,14,14,16,20,26,34. All are at least 12.\n',
          plan: recordLeanPlan,
        })
      );
      assert.match(
        // #157: a standing record is described with `ch target`; a GO ranks only open problems.
        await client.run(['target'], {
          answers: [
            ['Describe the problem you want to attempt', `${candidate.statement}\x04`],
            ['Run the route check before this attempt works?', '\r'],
            ['Attempt exactly this target?', '\x1b[B\r'],
          ],
        }),
        met
      );
      const account = (await new LaunchAccounts(launchAccountFile(client.env)).active())!;
      const index = new NoveltyIndex(client.env, account.accountId, f.service, account.receipt!);
      const [attempt] = (await index.read())!;
      assert.ok(attempt?.eligibleResultId);
      await client.scenario(packagedScenario());
      assert.match(
        await client.run(['novelty', attempt.attemptId, '--yes']),
        /No earlier record found\nCoverage: No earlier work read in full\./
      );
      const novelty = (await index.read())![0]!.noveltyCheck.at(-1)!;
      assert.equal(novelty.verdict, 'no_prior_found');
      assert.deepEqual(novelty.input.problem.standingRecord, candidate.standingRecord);
      assert.deepEqual(novelty.input.claim.standingRecordResult?.value, { numerator: '12', denominator: '1' });
      assert.equal(novelty.input.claim.resultRevisionId, attempt.eligibleResultId);
      const requests = (await client.audits()).filter(
        (entry) => entry.kind === 'dispatch' && entry.outputRole === 'novelty_check' && !modelAccessProbe(entry)
      );
      assert.equal(requests.length, 2);
      for (const dispatch of requests) {
        const { request } = JSON.parse(await fs.readFile(path.join(dispatch.evidence, 'prepared.json'), 'utf8'));
        const lines = request.user.split('\n');
        const input = JSON.parse(lines[lines.indexOf('Task input (JSON):') + 1]);
        assert.deepEqual(input, novelty.input);
        assert.match(input.searchInstructions ?? '', /equivalent to or stronger than/i);
        assert.ok(
          input.lookups.some(({ query }: { query: string }) => /at least 12 dimensionless lower bound/.test(query))
        );
        assert.ok(
          input.lookups.some(({ query }: { query: string }) => /domain size 8 linear coefficient 5/.test(query))
        );
      }
      assert.match(await client.run(['publish']), /Nothing to publish/);
      await installRecordLean(client);
      await client.scenario(
        recordVerificationScenario({
          header: 'module\nimport Mathlib.Data.Nat.Basic\n',
          type: '(∀ x : Fin 8, 12 ≤ x.val * x.val + 20 - 5 * x.val) ∧ (10 : Nat) < 12',
          proof: 'by decide',
          summary:
            'For each natural-number input from zero through seven, twelve is a lower bound and is greater than ten.',
          hypotheses: 'The input is a natural number from zero through seven.',
          moduleSyntax: true,
        })
      );
      assert.match(
        await runRecordVerification(t, client, account.accountId, attempt.attemptId, 4 * 60_000),
        /Model review · /
      );
      const passed = (await index.read())![0]!.verified!.at(-1)!;
      assert.equal(passed.status, 'passed');
      assert.equal(passed.resultRevisionId, attempt.eligibleResultId);
      assert.equal(passed.targetVersionId, attempt.problem.targetVersionId);

      const env: NodeJS.ProcessEnv = client.env;
      // The novelty replay returns an empty article for this URL. Publication has its own byline fixture.
      delete env.CH_TEST_NOVELTY_REPLAY;
      const fixture = await installedPublicationFixtures(path.join(f.scratch, 'native'));
      Object.assign(client.env, {
        CH_TEST_PUBLICATION_PAPER: fixture.paper,
        CH_TEST_PUBLICATION_GITHUB: fixture.repositories,
      });
      const buildMount = process.env.COLDHARVEST_TEST_PUBLICATION_BUILD_TMPFS;
      if (buildMount) Object.assign(client.env, { PUBLICATION_BUILD_TMPFS: buildMount });
      const authored = packagedScenario();
      Object.assign(authored.launchRoles as Record<string, unknown>, {
        verify_review: publicationPhase('publication-readme-review', {
          kind: 'verify_review',
          verdict: 'matches',
          note: 'The manuscript agrees with the approved finite claim.',
          scopeReview: null,
        }),
        publish: publicationPhase(
          'bound-draft',
          installedPublicationOutput(passed, novelty.checkedAt, '#!/bin/sh\nexit 1\n'),
          4000
        ),
      });
      await client.scenario(authored);
      const select: [string, string] = ['Choose an attempt to publish', '\r'];
      const author: [string, string] = ['Draft the documents and review the README', '\x1b[D\r'];
      const drafting = await client.run(['publish', '--formalizer', 'openai'], {
        code: 130,
        answers: [select, author, ['Name the private GitHub repository', '\x1b']],
        timeoutMs: 5 * 60_000,
      });
      assert.match(drafting, /Checking publication package/);
      assert.match(drafting, /Name the private GitHub repository/);
      const dispatches = (await client.audits()).filter(({ kind }) => kind === 'dispatch');
      assert.doesNotMatch(
        drafting,
        /The README scope review was unavailable|The README prose did not pass scope review/
      );
      const publication = path.join(path.dirname(launchJournalRoot(client.env)), 'publication', account.accountId);
      const executionRoots = (await fs.readdir(publication)).filter((name) => name.startsWith('executions-'));
      assert.equal(executionRoots.length, 1);
      const paidRoot = path.join(publication, executionRoots[0]!);
      const executions = await fs.readdir(paidRoot);
      assert.equal(executions.length, 1);
      const paid = path.join(paidRoot, executions[0]!);
      const reviewMarkers = (await fs.readdir(paid)).filter((name) => /^readme-review-.*\.json$/u.test(name));
      assert.equal(reviewMarkers.length, 1);
      const reviewId = JSON.parse(await fs.readFile(path.join(paid, reviewMarkers[0]!), 'utf8'));
      const reviewReceipt = JSON.parse(await fs.readFile(path.join(paid, reviewId, 'publication-usage.json'), 'utf8'));
      assert.ok(reviewReceipt.spendMicrousd > 0);
      // A launch-role scenario's audit carries the provider's input, not the execution ID: the review is found by its
      // exact request text.
      const reviewUser = JSON.parse(await fs.readFile(path.join(paid, reviewId, 'prepared.json'), 'utf8')).request.user;
      const reviewText = JSON.stringify(reviewUser).slice(1, -1);
      assert.equal(dispatches.filter(({ input }) => JSON.stringify(input ?? null).includes(reviewText)).length, 1);
      const usage = JSON.parse(await fs.readFile(path.join(paid, 'publication-usage.json'), 'utf8'));
      assert.ok(usage.spendMicrousd > 0);
      const { request } = JSON.parse(await fs.readFile(path.join(paid, 'prepared.json'), 'utf8'));
      const lines = request.user.split('\n');
      const authorInput = JSON.parse(lines[lines.indexOf('Task input (JSON):') + 1]!);
      assert.equal(authorInput.originalQuestion.url, citation.url);
      assert.equal(authorInput.originalQuestion.location, 'Table 2, row 3');
      assert.equal(authorInput.originalQuestion.record.sourceVersion, 'First edition');
      assert.match(authorInput.originalQuestion.record.comparison, /2 dimensionless above the incumbent/);
      assert.match(request.system, /exact value or bound/);
      const repositories = () => fs.readFile(fixture.repositories, 'utf8').then(JSON.parse);
      assert.deepEqual(await repositories(), {});
      await client.scenario({ ...packagedScenario(), mode: 'signed_out' });
      assert.match(
        await client.run(['publish', '--formalizer', 'openai'], {
          code: 130,
          answers: [
            select,
            ['Use saved publication documents', '\x1b[D\r'],
            ['Name the private GitHub repository', '\x1b'],
          ],
          timeoutMs: 5 * 60_000,
        }),
        /Name the private GitHub repository/
      );
      assert.equal((await client.audits()).filter(({ kind }) => kind === 'dispatch').length, dispatches.length);
      assert.deepEqual(await repositories(), {});

      const known = packagedScenario() as { launchRoles: Record<string, any> };
      const report = postSolveNoveltyOutputSchema.parse({
        ...outputFixtures().novelty_check,
        verdict: 'prior_found',
        summary: 'The fixture paper proves an equivalent bound over the identical domain.',
        searches: [
          {
            service: 'Reference lookup',
            query: 'Equivalent or stronger results for the same eight inputs',
            outcome: 'Read a full proof with the same polynomial and domain.',
          },
        ],
        sources: [
          {
            url: 'https://example.org/synthetic-equivalent-bound',
            title: 'A prior exhaustive finite bound',
            authors: ['Synthetic Prior Author'],
            year: 2025,
            access: 'full_text',
            relation: 'same_result',
            evidenceKind: 'proof',
            evidence: 'The same polynomial is bounded below by twelve for each of the eight inputs.',
          },
        ],
        coverage: [],
        lean: [],
      });
      for (const { scenario } of known.launchRoles.novelty_check.cases)
        Object.assign(scenario, { research: report, submissions: [report] });
      env.CH_TEST_NOVELTY_REPLAY = replay;
      await client.scenario(known);
      assert.match(
        await client.run(['novelty', attempt.attemptId, '--yes']),
        // N2b (go-v2.29): the binary found headline, then the record it found.
        /Earlier work found\n- .*A prior exhaustive finite bound\. https:\/\/example\.org\/synthetic-equivalent-bound/
      );
      const prior = (await index.read())![0]!.noveltyCheck.at(-1)!;
      assert.equal(prior.verdict, 'prior_found');
      assert.ok(prior.providers.every(({ delivery }) => delivery.output?.sources[0]?.url === report.sources[0]!.url));
      assert.match(await client.run(['publish']), /Nothing to publish/);
      assert.deepEqual(await repositories(), {});
    },
    { wallClock: true }
  );
});

test('installed guest research attaches to the development account on a standalone development login (J)', {
  timeout: 240_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f, undefined, 0, true, true);
      const accounts = new LaunchAccounts(launchAccountFile(client.env));
      const guest = await accounts.guestState();
      assert.ok(guest?.participantId);
      assert.equal((await accounts.active())?.handle, 'anonymous');
      assert.notEqual(guest.participantId, f.account.participant.id);
      assert.match(client.setupOutput, ended, 'the first interactive go continues after setup');
      assert.match(client.setupOutput, /Next: (CH-\d+|candidate 1)/);
      assert.match(await client.run(['logout']), /Guest receipt preserved/);
      assert.equal((await accounts.active())?.accountId, guest.participantId);
      const run = await f.collection('runs').findOne({ ownerParticipantId: guest.participantId });
      assert.ok(run);
      const auditsBefore = withoutHarnessProbes(await client.audits()).length;
      // Outside a terminal nothing is attached: the participant has not been asked.
      assert.match(
        await client.run(['login']),
        /Guest research was not attached: run ch login in an interactive terminal/
      );
      assert.equal((await accounts.guestState())?.participantId, guest.participantId);
      assert.equal((await f.collection('runs').findOne({ _id: run._id })).ownerParticipantId, guest.participantId);
      // K: the development account has never chosen its settings; the guest's are carried over at sign-in.
      await f
        .collection('participants')
        .updateOne({ _id: f.account.participant.id }, { $set: { providers: [], defaultProvider: null } });
      const guestPreferences = (await accounts.retainedGuest())!.settings.preferences;
      // A standalone development server has no website sign-in: the development login itself attaches the guest,
      // once the participant continues past the attachment notice (Enter). Then only the account's own contribution
      // consent is asked; fields, work type and provider access are not.
      const login = await client.run(['login'], {
        answers: [
          ['Continue?', '\r'],
          ['Contribute under this policy?', '\x1b[D\r'],
        ],
      });
      assert.match(login, /Signing in as Synthetic-Participant attaches this install’s completed guest/);
      assert.match(login, /The guest’s fields, work type and provider access are kept for this account\./);
      assert.doesNotMatch(
        login,
        /Where should we look by default|Which providers do you want to use|Work type to research/
      );
      assert.match(login, /Guest research attached\./);
      assert.doesNotMatch(login, /stays anonymous/);
      const account = (await accounts.active())!;
      assert.equal(account.accountId, f.account.participant.id);
      assert.deepEqual(account.claimedGuests, [guest.participantId]);
      // The guest's receipt was revoked by the claim and is deleted; the run now belongs to the account.
      assert.equal(await accounts.guestState(), null);
      assert.equal(await accounts.retainedGuest(), null);
      assert.equal((await f.collection('runs').findOne({ _id: run._id })).ownerParticipantId, f.account.participant.id);
      assert.equal(
        await f
          .collection('account_events')
          .countDocuments({ kind: 'guest_merged', guestParticipantId: guest.participantId }),
        1
      );
      // Login dispatched no research (the harness version probes of setup aside).
      assert.equal(withoutHarnessProbes(await client.audits()).length, auditsBefore);
      const developer = await f.collection('participants').findOne({ _id: f.account.participant.id });
      // Provider order is not a preference: setup saves the routes in its own order.
      const routeOrder = (routes: { provider: string; mode: string }[]) =>
        routes.map(({ provider, mode }) => `${provider}:${mode}`).sort();
      assert.deepEqual(
        [routeOrder(developer.providers), developer.defaultProvider, developer.workTypes, developer.fields],
        [
          routeOrder(guestPreferences.providers),
          guestPreferences.defaultProvider,
          guestPreferences.workTypes,
          guestPreferences.fields,
        ]
      );
      assert.equal(account.disclosures.contribution, LAUNCH_CONTRIBUTION_VERSION);
      // A later login has nothing left to attach and says nothing about it.
      const again = await client.run(['login']);
      assert.doesNotMatch(again, /guest research/i);
      assert.equal((await accounts.active())?.accountId, f.account.participant.id);
    },
    { wallClock: true }
  );
});

test('installed guest login creates and reauthenticates the account through research device authorization', {
  timeout: 240_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f, undefined, 0, true);
      const accounts = new LaunchAccounts(launchAccountFile(client.env));
      const guest = await accounts.guestState();
      assert.ok(guest?.participantId);
      const before = await accounts.active();
      assert.equal(before?.handle, 'anonymous');
      // Client-go E (go-v2.25): the notice's Continue accepted the Terms, and the real server recorded that version.
      // The notice wraps at the terminal's width: its guide marks and line breaks are not part of the sentence.
      assert.match(
        client.setupOutput.replace(/\r?\n│ +/g, ' '),
        /By continuing, you accept the Terms of Use at coldharvest\.io\/terms and the Privacy Policy at coldharvest\.io\/privacy\./
      );
      const recorded = await f.collection('participants').findOne({ _id: guest.participantId });
      assert.equal(recorded.termsVersion, TERMS_VERSION);
      assert.ok(recorded.termsAcceptedAt instanceof Date);
      let webAuth: any;
      let firstUrl = '';
      const pendingAuthorization = () =>
        accounts
          .browserAuthorization()
          .then((state) => state.pending)
          .catch((error: unknown) => {
            // The installed process owns the file while replacing this state. Observe the next
            // coherent read, rather than treating a normal short lock as an authorization failure.
            if (error instanceof PrivateStoreError && error.reason === 'busy') return null;
            throw error;
          });
      const output = await client.run(['login'], {
        answers: [['Terminal code:', '']],
        during: async (_child, signal) => {
          let grant;
          while (!(grant = await pendingAuthorization())) {
            await delay(20, undefined, { signal });
          }
          firstUrl = grant.verificationUriComplete;
          const url = new URL(firstUrl);
          const { token } = await f.server.createOnboarding(
            f.store,
            {
              provider: 'google',
              issuer: 'https://accounts.google.com',
              subject: randomUUID(),
              providerLogin: null,
              email: 'guest@example.test',
              emailVerified: true,
              avatarUrl: null,
            },
            null,
            url.pathname + url.search,
            { expiresAt: new Date(Date.now() + 60_000) }
          );
          const created = await f.server.completeOnboarding(f.store, {
            token,
            username: 'new_guest',
            termsVersion: 'synthetic',
            guestCode: grant.userCode,
          });
          webAuth = await f.server.authenticateWebSession(f.store, created.token);
          assert.ok(webAuth);
          // Account creation committed and revoked the guest receipt, but the grant expires
          // before the terminal receives its account receipt. It must recover without enrolling again.
          f.advance(601_000);
          const original = grant.deviceCode;
          while (!(grant = await pendingAuthorization()) || grant.deviceCode === original) {
            await delay(20, undefined, { signal });
          }
          const recovered = new URL(grant.verificationUriComplete);
          assert.equal(recovered.searchParams.get('research'), 'account');
          const approval = await f.server.reviewCliAuthorization(f.store, webAuth, {
            action: 'approve',
            userCode: grant.userCode,
            authorizationId: recovered.searchParams.get('request'),
          });
          assert.equal(approval.purpose, 'research');
        },
      });
      // The code ends its line, so a double-click copies it without punctuation; the instruction follows on its own line.
      assert.match(output, /Terminal code: [A-Z0-9-]+(?:\x1b\[[0-9;]*m)* *\r?\n/);
      assert.ok(output.includes(firstUrl), 'the complete URL is contiguous in 80-column PTY output');
      assert.equal((await accounts.active())?.accountId, guest.participantId);
      assert.equal((await accounts.active())?.handle, 'new_guest');
      assert.notEqual((await accounts.active())?.receipt, before?.receipt);
      assert.equal(await accounts.guestState(), null);
      assert.ok((await accounts.browserAuthorization()).preferred);
      // Later login is browser-approved, not the configured development account.
      await client.run(['login'], {
        during: async (_child, signal) => {
          let grant;
          while (!(grant = await pendingAuthorization())) await delay(20, undefined, { signal });
          const url = new URL(grant.verificationUriComplete);
          assert.equal(url.searchParams.get('research'), 'account');
          await f.server.reviewCliAuthorization(f.store, webAuth, {
            action: 'approve',
            userCode: grant.userCode,
            authorizationId: url.searchParams.get('request'),
          });
        },
      });
      assert.equal((await accounts.active())?.accountId, guest.participantId);
      const freshHome = path.join(f.scratch, 'fresh-browser-home');
      await fs.mkdir(freshHome, { mode: 0o700 });
      const freshEnv = {
        ...client.env,
        HOME: freshHome,
        XDG_CONFIG_HOME: path.join(freshHome, 'config'),
        XDG_STATE_HOME: path.join(freshHome, 'state'),
      };
      const freshAccounts = new LaunchAccounts(launchAccountFile(freshEnv));
      await installed(['login'], client.cwd, freshEnv, {
        during: async (_child, signal) => {
          let grant;
          while (
            !(grant = await freshAccounts
              .browserAuthorization()
              .then((state) => state.pending)
              .catch((error: unknown) => {
                if (error instanceof PrivateStoreError && error.reason === 'busy') return null;
                throw error;
              }))
          )
            await delay(20, undefined, { signal });
          const url = new URL(grant.verificationUriComplete);
          await f.server.reviewCliAuthorization(f.store, webAuth, {
            action: 'approve',
            userCode: grant.userCode,
            authorizationId: url.searchParams.get('request'),
          });
        },
      });
      assert.equal((await freshAccounts.active())?.accountId, guest.participantId);
      assert.equal(await freshAccounts.guestState(), null);
    },
    { website: true, websiteResearch: true, wallClock: true }
  );
});

test('#192: with no terminal, go stops for a person to accept the terms and choose a provider, runs only on the chosen one, ends with one JSON summary, and a headless login keeps the research', {
  timeout: 240_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      // A fresh machine with no terminal (a container, a CI job or an agent's shell): every command runs on pipes.
      const client = await recoveryClient(f, undefined, 0, true, false, '', false, true);
      const accounts = new LaunchAccounts(launchAccountFile(client.env));
      const summarized = async (args: string[], code: number) => {
        const streams = { stdout: '', stderr: '' };
        await client.run(args, { code, streams });
        // Exactly one JSON object, on one line, is all of stdout; the progress a person would read is on stderr.
        assert.match(streams.stdout, /^\{[^\n]*\}\n$/, streams.stdout);
        return { stderr: streams.stderr, summary: JSON.parse(streams.stdout), stdout: streams.stdout };
      };
      /** A harness's `--version`: a local check, not a provider call. */
      const versionCheck = (row: { kind?: string; args?: unknown }) =>
        row.kind === 'launch' && Array.isArray(row.args) && row.args.length === 1 && row.args[0] === '--version';
      /** What the harnesses did besides their version checks: provider calls and research. */
      const providerWork = async () =>
        (await client.audits()).filter((row: { kind?: string; args?: unknown }) => !versionCheck(row));
      const refused = await summarized(['go', '--yes', '--json'], EXIT.setup);
      // Without a person's acceptance no guest is created and the human text is today's: it never names the flag.
      assert.match(refused.stderr, /Run ch login to begin\./);
      assert.doesNotMatch(refused.stderr, /accept-terms|--yes|--json/);
      assert.deepEqual(
        [refused.summary.format, refused.summary.outcome, refused.summary.exitCode, refused.summary.identity],
        ['coldharvest-run-summary-v1', 'needs_terms', EXIT.setup, null]
      );
      // The summary says what a person accepts and asks for them; it never offers a command that accepts.
      assert.deepEqual(
        [refused.summary.action, refused.summary.next, refused.summary.terms.url, refused.summary.terms.version],
        ['ask_human', null, 'https://coldharvest.io/terms', TERMS_VERSION]
      );
      assert.equal(refused.summary.terms.contributionPolicy, LAUNCH_CONTRIBUTION_VERSION);
      assert.match(refused.summary.terms.public, /exact prompts and model inputs/);
      assert.doesNotMatch(refused.stdout, /accept-terms/);
      assert.deepEqual(await client.audits(), []);
      assert.equal(await accounts.guestState(), null);
      assert.equal(await f.collection('participants').countDocuments({ identityKind: 'guest' }), 0);

      // go-v2.61: while the operator closes runs started without a terminal, the guest itself is refused in the
      // service's words; nothing is kept for it, so a later command asks again.
      const store = f.store as {
        access?: { prelaunch: boolean; signupsPaused: boolean; nonInteractiveClosed?: boolean };
      };
      store.access = { prelaunch: false, signupsPaused: false, nonInteractiveClosed: true };
      // The API reads its site access when it is served, as a hosted one reads its configuration; it moves port.
      const reserve = async () => {
        await f.restart();
        client.env.CH_TEST_BACKEND_PORT = String(f.port);
      };
      await reserve();
      const closed = await summarized(['go', '--accept-terms', '--yes', '--json'], EXIT.setup);
      assert.match(
        closed.stderr,
        /isn't accepting runs started without a terminal right now\.[^\n]* Nothing was started\./
      );
      assert.deepEqual(
        [closed.summary.outcome, closed.summary.refusal?.code, closed.summary.identity],
        ['refused', 'NONINTERACTIVE_CLOSED', null]
      );
      assert.equal(await accounts.guestState(), null);
      assert.equal(await f.collection('participants').countDocuments({ identityKind: 'guest' }), 0);
      delete store.access;
      await reserve();

      // The person accepted: the notice is shown in full and accepted as its Continue accepts it (the server records the
      // terms version). Both harnesses are installed and no provider is chosen: `--yes` never chooses one, so setup
      // stops with nothing saved, naming the installed ones.
      const choose = await summarized(['go', '--accept-terms', '--yes', '--json'], EXIT.setup);
      assert.match(
        choose.stderr.replace(/\s+/g, ' '),
        /By continuing, you accept the Terms of Use at coldharvest\.io\/terms and the Privacy Policy at coldharvest\.io\/privacy\./
      );
      assert.match(choose.stderr, /Accepted with --accept-terms\./);
      const guest = (await accounts.guestState())!;
      assert.ok(guest?.participantId);
      const recorded = await f.collection('participants').findOne({ _id: guest.participantId });
      assert.equal(recorded.termsVersion, TERMS_VERSION);
      assert.match(
        choose.stderr,
        /No provider is chosen for ColdHarvest on this machine \(installed here: [^)]+\)\. Run ch setup to choose\. Nothing was started\./
      );
      assert.doesNotMatch(choose.stderr, /--provider/);
      assert.deepEqual(
        [choose.summary.outcome, choose.summary.action, choose.summary.identity, choose.summary.next],
        ['needs_provider', 'ask_human', 'guest', null]
      );
      assert.deepEqual(choose.summary.providers.map((entry: { provider: string }) => entry.provider).sort(), [
        'anthropic',
        'openai',
      ]);
      assert.equal(choose.summary.choose, 'ch go --yes --json --provider <provider> [--provider <provider>]');
      // Nothing this setup answered was saved, so no default is reported as if it were.
      assert.equal(choose.summary.setupDefaults, undefined);
      assert.deepEqual((await accounts.active())!.settings.preferences.providers, []);
      // Nothing but version checks ran: no provider call and no research before the person's choice.
      assert.deepEqual(await providerWork(), []);
      assert.equal((await client.invocations()).length, 0);

      // The person chose Claude Code: only it is set up and used.
      const done = await summarized(['go', '--yes', '--json', '--provider', 'anthropic'], EXIT.ok);
      assert.match(done.stderr, /Provider access \(your choice\): Claude Code · Anthropic subscription\./);
      assert.match(done.stderr, /ch setup changes these\./);
      assert.doesNotMatch(done.stderr, /npm install --global|Run the route check/);
      assert.deepEqual(
        (await accounts.active())!.settings.preferences.providers.map((choice) => choice.provider),
        ['anthropic']
      );
      const launched = (await providerWork()).filter((row: { kind?: string }) => row.kind === 'launch');
      assert.ok(launched.length > 0);
      // Each row names the harness that ran: only Claude Code did.
      assert.deepEqual([...new Set(launched.map((row: { provider?: string }) => row.provider))], ['claude']);
      assert.match(done.stderr, ended);
      const { summary } = done;
      assert.deepEqual([summary.exitCode, summary.identity], [EXIT.ok, 'guest']);
      assert.match(summary.outcome, /^(completed|closed|open)$/);
      assert.match(summary.target.id, /^CH-\d+$/);
      assert.equal(typeof summary.target.title, 'string');
      assert.equal(typeof summary.headline, 'string');
      assert.ok(summary.stages.includes('solve'), summary.stages);
      const solves = summary.lanes.filter((lane: { role: string }) => lane.role === 'solve');
      assert.ok(solves.length > 0, JSON.stringify(summary.lanes));
      for (const lane of summary.lanes) {
        assert.equal(lane.provider, 'anthropic');
        assert.equal(lane.route, 'subscription');
        assert.equal(typeof lane.model, 'string');
      }
      for (const lane of solves) assert.match(lane.computation, /^(sandboxed|none|none:sandbox_unavailable)$/);
      assert.ok(summary.results.length > 0);
      assert.equal(typeof summary.resultsFolder, 'string');
      assert.equal(summary.targetUrl, null, 'a development build has no public target page');
      assert.match(summary.next ?? '', /^ch /);
      assert.equal(summary.keepCredit.command, 'ch login');
      // The summary is public research and a hint, never a credential.
      const receipt = (await accounts.active())!.receipt!;
      assert.equal(done.stdout.includes(receipt), false);
      const run = await f.collection('runs').findOne({ ownerParticipantId: guest.participantId });
      assert.ok(run);

      // W2: `ch login` on the same pipes prints the link and code (no browser is opened) and waits; signing up on the
      // website with the code, then approving, keeps the guest's research.
      let link = '';
      const login = await client.run(['login'], {
        during: async (_child, signal) => {
          let grant;
          while (
            !(grant = await accounts
              .browserAuthorization()
              .then((state) => state.pending)
              .catch((error: unknown) => {
                if (error instanceof PrivateStoreError && error.reason === 'busy') return null;
                throw error;
              }))
          )
            await delay(20, undefined, { signal });
          link = grant.verificationUriComplete;
          const url = new URL(link);
          assert.equal(url.searchParams.get('research'), 'guest');
          const { token } = await f.server.createOnboarding(
            f.store,
            {
              provider: 'google',
              issuer: 'https://accounts.google.com',
              subject: randomUUID(),
              providerLogin: null,
              email: 'headless@example.test',
              emailVerified: true,
              avatarUrl: null,
            },
            null,
            url.pathname + url.search,
            { expiresAt: new Date(Date.now() + 60_000) }
          );
          const created = await f.server.completeOnboarding(f.store, {
            token,
            username: 'headless_guest',
            termsVersion: 'synthetic',
            guestCode: grant.userCode,
          });
          // Signing up pins the grant to the new account; the person then approves it on the website.
          const webAuth = await f.server.authenticateWebSession(f.store, created.token);
          assert.ok(webAuth);
          await f.server.reviewCliAuthorization(f.store, webAuth, {
            action: 'approve',
            userCode: grant.userCode,
            authorizationId: url.searchParams.get('request'),
          });
        },
      });
      assert.ok(link && login.includes(link), login);
      assert.match(login, /Terminal code: [A-Z0-9-]+\n/);
      const account = (await accounts.active())!;
      assert.deepEqual([account.accountId, account.handle], [guest.participantId, 'headless_guest']);
      assert.equal(await accounts.guestState(), null);
      assert.equal((await f.collection('runs').findOne({ _id: run._id })).ownerParticipantId, guest.participantId);
    },
    { website: true, websiteResearch: true, wallClock: true }
  );
});

test('installed guest login attaches runs from two guest installations to an already verified website account', {
  timeout: 240_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const onboarding = await f.server.createOnboarding(
        f.store,
        {
          provider: 'google',
          issuer: 'https://accounts.google.com',
          subject: randomUUID(),
          providerLogin: null,
          email: 'existing@example.test',
          emailVerified: true,
          avatarUrl: null,
        },
        null,
        null,
        { expiresAt: new Date(Date.now() + 60_000) }
      );
      const created = await f.server.completeOnboarding(f.store, {
        token: onboarding.token,
        username: 'existing_guest',
        termsVersion: 'synthetic',
      });
      const webAuth = await f.server.authenticateWebSession(f.store, created.token);
      assert.ok(webAuth);
      for (const suffix of ['-one', '-two']) {
        const client = await recoveryClient(f, undefined, 0, true, true, suffix);
        const accounts = new LaunchAccounts(launchAccountFile(client.env));
        const guest = await accounts.active();
        assert.ok(guest?.receipt);
        assert.equal(guest.handle, 'anonymous');
        const run = await f.collection('runs').findOne({ ownerParticipantId: guest.accountId });
        assert.ok(run);
        const local = (await client.invocations()).find((entry) => entry.workflow?.runId === run._id);
        assert.ok(local?.workspace?.path);
        const retainedPath = local.workspace.path;
        let previousDeviceCode: string | null = null;
        if (suffix === '-one') {
          // A .22 client could have approved this same website grant under
          // the old explicit no-merge promise. It must not authorize a claim.
          const oldClient = {
            name: 'coldharvest' as const,
            version: '0.0.0-dev.0',
            contractRevision: 'go-v2.22' as const,
          };
          const prior = await accounts.loginAttempt(oldClient);
          const old = await f.service.call(
            'accountAuthorization',
            {},
            { protocol: 'go-v2', client: oldClient },
            guest.receipt,
            f.signal
          );
          await accounts.saveAuthorization(old, null, prior.idempotencyKey);
          await f.server.reviewCliAuthorization(f.store, webAuth, {
            action: 'approve',
            userCode: old.userCode,
            authorizationId: new URL(old.verificationUriComplete).searchParams.get('request'),
          });
          previousDeviceCode = old.deviceCode;
        }
        const approve: NonNullable<NonNullable<Parameters<typeof installed>[3]>['during']> = async (_child, signal) => {
          let grant;
          while (
            !(grant = await accounts
              .browserAuthorization()
              .then((state) => state.pending)
              .catch((error: unknown) => {
                if (error instanceof PrivateStoreError && error.reason === 'busy') return null;
                throw error;
              })) ||
            grant.deviceCode === previousDeviceCode
          )
            await delay(20, undefined, { signal });
          const url = new URL(grant.verificationUriComplete);
          assert.equal(url.searchParams.get('research'), 'guest');
          await f.server.reviewCliAuthorization(f.store, webAuth, {
            action: 'approve',
            userCode: grant.userCode,
            authorizationId: url.searchParams.get('request'),
          });
        };
        if (suffix === '-one') {
          const marker = path.join(client.env.HOME, 'drop-guest-claim');
          await fs.writeFile(marker, 'after');
          const lost = await client.run(['login'], { code: 4, during: approve });
          assert.match(lost, /previous browser approval predates guest attachment/);
          assert.match(lost, /Guest research was not confirmed/);
          assert.equal(await fs.readFile(marker + '.observed', 'utf8'), 'committed\n');
          assert.equal((await accounts.active())?.receipt, guest.receipt);
          assert.equal(
            (await f.collection('runs').findOne({ _id: run._id })).ownerParticipantId,
            created.participant._id
          );
          await fs.rm(marker);
        } else {
          const hanging = packagedScenario() as { launchRoles: Record<string, any> };
          hanging.launchRoles.scout = { mode: 'hang' };
          await client.scenario(hanging);
          const dispatches = (await client.audits()).filter((event) => event.kind === 'dispatch').length;
          await client.run(['go'], {
            code: 130,
            during: async (child, signal) => {
              while (!signal.aborted) {
                if ((await client.audits()).filter((event) => event.kind === 'dispatch').length > dispatches) {
                  child.kill('SIGINT');
                  return;
                }
                await delay(20, undefined, { signal });
              }
            },
          });
          const blocked = await client.run(['login'], { code: 3, during: approve });
          assert.match(blocked, /Finish or close the guest’s active attempt/);
          assert.equal((await accounts.active())?.receipt, guest.receipt);
          assert.equal((await f.collection('runs').findOne({ _id: run._id })).ownerParticipantId, guest.accountId);
          await client.run(['close'], { answers: [['Close this attempt?', '\x1b[B\r']] });
        }
        // A provider key saved for the guest moves into the account's own key storage on attachment.
        const guestKey = 'fixture-guest-key' + suffix + '-' + randomUUID();
        await accounts.update(guest.accountId, { keys: { openai: guestKey, anthropic: null } });
        const output = await client.run(['login']);
        assert.match(output, /Guest research attached/);
        assert.equal((await accounts.active())?.accountId, created.participant._id);
        assert.equal(await accounts.guestState(), null);
        assert.deepEqual((await accounts.active())?.keys, { openai: guestKey, anthropic: null });
        const stored = JSON.parse(await fs.readFile(launchAccountFile(client.env), 'utf8'));
        assert.deepEqual(
          stored.accounts.find((value: { accountId: string }) => value.accountId === guest.accountId).keys,
          { openai: null, anthropic: null }
        );
        assert.match(output, /The guest’s OpenAI API key now belongs to this account\./);
        // The server revoked the guest receipt in the claim: it is deleted, and the moved key is held only in the
        // account's own slot.
        const text = await fs.readFile(launchAccountFile(client.env), 'utf8');
        assert.ok(!text.includes(guest.receipt));
        assert.equal(text.split(guestKey).length - 1, 1);
        // Setup below answers for an account without API keys.
        await accounts.update(created.participant._id, { keys: { openai: null, anthropic: null } });
        assert.equal(
          (await f.collection('runs').findOne({ _id: run._id })).ownerParticipantId,
          created.participant._id
        );
        assert.equal((await f.collection('runs').findOne({ _id: run._id })).runNumber, run.runNumber);
        assert.deepEqual((await accounts.active())?.claimedGuests, [guest.accountId]);
        // The second recipient already has a remote attempt from the first
        // installation. Before sync, neither novelty nor verification may see
        // a partial one-row index and accidentally select a provider task.
        assert.equal((await accounts.active())?.claimedIndexPending, false);
        const loginIndex = (await fs.readFile(noveltyIndexFile(client.env), 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        assert.equal(
          loginIndex.filter((row) => row.participantId === created.participant._id).length,
          suffix === '-one' ? 1 : 2
        );

        // Setup consent is account-specific and must not be fabricated by the claim.
        const recipient = await accounts.active();
        assert.ok(recipient);
        await client.run(['setup'], {
          answers: [
            ['Contribute under this policy?', '\x1b[D\r'],
            [
              'Which providers do you want to use',
              recipient.settings.preferences.providers.length ? '\r' : ' \x1b[B\x1b[B \r',
            ],
            ['Where should we look by default', '\r'],
            ['Which provider should be the default', '\r'],
          ],
        });
        // Preserve the original folder as a fixture, then rebuild its original
        // location using the confirmed alias and the recipient's server receipt.
        await fs.rename(retainedPath, retainedPath + '-retained');
        const synced = await client.run(['sync', '--path', retainedPath]);
        assert.match(synced, /Run index rebuilt/);
        assert.ok((await fs.stat(retainedPath)).isDirectory());
        const indexed = (await fs.readFile(noveltyIndexFile(client.env), 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        assert.ok(
          indexed.some(
            (row) =>
              row.attemptId === local.workflow!.id &&
              row.participantId === created.participant._id &&
              row.resultsPath === retainedPath
          )
        );
        assert.ok(!indexed.some((row) => row.participantId === guest.accountId));
      }
      assert.equal(await f.collection('runs').countDocuments({ ownerParticipantId: created.participant._id }), 2);
    },
    { website: true, websiteResearch: true, wallClock: true }
  );
});

test('installed login with a revoked guest receipt signs into a verified account and keeps the guest separate', {
  timeout: 240_000,
}, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f, undefined, 0, true);
      const accounts = new LaunchAccounts(launchAccountFile(client.env));
      const guest = await accounts.active();
      assert.ok(guest?.receipt);
      // Synthetic fault: the original session is revoked, not deleted.
      const revoked = await f
        .collection('sessions')
        .updateOne({ ownerParticipantId: guest.accountId }, { $set: { revokedAt: new Date(), updatedAt: new Date() } });
      assert.equal(revoked.modifiedCount, 1);
      const onboarding = await f.server.createOnboarding(
        f.store,
        {
          provider: 'google',
          issuer: 'https://accounts.google.com',
          subject: randomUUID(),
          providerLogin: null,
          email: 'separate@example.test',
          emailVerified: true,
          avatarUrl: null,
        },
        null,
        null,
        { expiresAt: new Date(Date.now() + 60_000) }
      );
      const created = await f.server.completeOnboarding(f.store, {
        token: onboarding.token,
        username: 'separate_guest',
        termsVersion: 'synthetic',
      });
      const webAuth = await f.server.authenticateWebSession(f.store, created.token);
      assert.ok(webAuth);
      const output = await client.run(['login'], {
        code: 3, // The user declines unrelated research setup.
        // The revoked guest receipt cannot begin a guest-bound grant, so the approval carries no attachment
        // notice: the account signs in without a claim, and the guest stays separate.
        answers: [['Contribute under this policy?', '\r']],
        during: async (_child, signal) => {
          let grant;
          while (
            !(grant = await accounts
              .browserAuthorization()
              .then((state) => state.pending)
              .catch((error: unknown) => {
                if (error instanceof PrivateStoreError && error.reason === 'busy') return null;
                throw error;
              }))
          )
            await delay(20, undefined, { signal });
          const url = new URL(grant.verificationUriComplete);
          assert.equal(url.searchParams.get('research'), 'account');
          await f.server.reviewCliAuthorization(f.store, webAuth, {
            action: 'approve',
            userCode: grant.userCode,
            authorizationId: url.searchParams.get('request'),
          });
        },
      });
      assert.match(output, /Guest research was not attached/);
      assert.doesNotMatch(output, /Attaching this install|Sign in to attach this install/);
      assert.equal((await accounts.active())?.accountId, created.participant._id);
      assert.equal((await accounts.retainedGuest())?.receipt, guest.receipt);
      assert.equal(await f.collection('account_events').countDocuments({ kind: 'guest_merged' }), 0);
    },
    { website: true, websiteResearch: true, wallClock: true }
  );
});

test('installed subfield helper bootstrap, pin and solve', { timeout: 300000 }, async (t) => {
  await withLaunchCoupled(
    t,
    async (f) => {
      const client = await recoveryClient(f);
      assert.match(await client.run(['go']), ended);
      const original = await f.collection('runs').findOne({});
      const { targetId, targetVersionId, ownerParticipantId } = original;
      const { researchFixtures } = await import(
        pathToFileURL(path.join(f.server.root, 'tests/helpers/research-fixtures.mts')).href
      );
      const seed = async (n: number) => {
        const { runs, findings } = researchFixtures();
        await f.collection('runs').insertOne({
          ...runs,
          ownerParticipantId,
          createdAt: new Date(f.store.now().getTime() - 3600000),
          targetId,
          targetVersionId,
          runNumber: n,
          origin: 'historical_import',
          evidenceCompleteness: 'historical_aggregate',
          historicalStarted: { value: null, precision: 'unknown', originalText: null },
          lifecycle: 'closed',
          closureReason: 'attempt_closed',
          closedAt: runs.createdAt,
        });
        await f.collection('findings').insertOne({ ...findings, targetId, targetVersionId, kind: 'counterexample' });
      };
      // go-v2.66: a helper is due after `helperRefreshInterval` (10) eligible public runs beyond its last version.
      for (let i = 101; i <= 110; i++) await seed(i);
      const scenario = packagedScenario() as { launchRoles: Record<string, any> };
      scenario.launchRoles.helper = {
        research: { lessons: [{ lesson: 'Check compactness first.', runNumbers: [101] }] },
      };
      await client.scenario(scenario);
      const accounts = new LaunchAccounts(launchAccountFile(client.env));
      const account = (await accounts.active())!;
      await accounts.update(account.accountId, { disclosures: { ...account.disclosures, contribution: null } });
      assert.match(
        await client.run(['helpers', 'refresh', '--due'], { code: 3 }),
        /acknowledge the contribution policy/
      );
      assert.equal(await f.collection('subfield_helpers').countDocuments(), 0);
      await accounts.update(account.accountId, { disclosures: account.disclosures });
      assert.match(await client.run(['helpers', 'refresh', '--due']), /helper v1 published/);
      const note = await f.collection('subfield_helpers').findOne({});
      assert.equal(note.writerRunId, null);
      // Nine more: the run itself is the tenth eligible run since v1, so its wrap-up says the helper became due.
      for (let i = 111; i <= 119; i++) await seed(i);
      const file = path.join(launchJournalRoot(client.env), account.accountId + '.json');
      let stale = '';
      const legacy = String(researchContractRevision) === 'go-v2.58';
      // #179: the run is saved (its results folder written) before its wrap-up asks for the helper's inputs. The
      // installed client notes its own folder's entries as it sends that request.
      const workspace = path.join(f.scratch, 'workspace');
      const before = new Set(await fs.readdir(workspace));
      const helperInputs = path.join(f.scratch, 'helper-inputs.jsonl');
      Object.assign(client.env, { CH_TEST_HELPER_INPUTS: helperInputs });
      const run = await client.run(['run', targetId, ...(legacy ? [] : ['--hint', 'Try another basis.'])], {
        during: async (_child, signal) => {
          while (!signal.aborted) {
            const raw = await fs.readFile(file, 'utf8');
            const entry = JSON.parse(raw).invocations.at(-1);
            if (entry.workflow?.status === 'active' && entry.workflow.selection?.targetVersionId === targetVersionId) {
              stale = raw;
              return;
            }
            await delay(100);
          }
        },
      });
      Reflect.deleteProperty(client.env, 'CH_TEST_HELPER_INPUTS');
      const [atInputs] = (await fs.readFile(helperInputs, 'utf8')).trimEnd().split('\n');
      const added = (JSON.parse(atInputs!) as [string, number | null][]).filter(([name]) => !before.has(name));
      const savedFirst = added.length === 1 && (added[0]![1] ?? 0) > 0;
      // #179 (the owner's call): the refresh is the run's wrap-up, in its critique's step, and the run says nothing of
      // the helper at its start. go-v2.66: after the step's line the wrap-up says which helper the run made due; the
      // card follows.
      assert.equal(savedFirst, true);
      assert.doesNotMatch(run, /Refreshing the|will also refresh|helper v\d|Could not publish/);
      const wrapUp = run.indexOf('Critique and wrap-up…');
      assert.ok(wrapUp > run.indexOf('Starting…'), run);
      assert.ok(run.indexOf('Critique and wrap-up\n') > wrapUp);
      const due = run.search(
        /The [a-z_.-]+ helper became due for a refresh during this run \(10 eligible public runs since the last version\)\./
      );
      assert.ok(due > run.indexOf('Critique and wrap-up\n'), run);
      assert.ok(due < run.indexOf('Results:'), run);
      const second = await f.collection('subfield_helpers').findOne({ version: 2 });
      const writer = await f.collection('runs').findOne({ _id: second.writerRunId });
      assert.equal(writer.hinted, legacy ? undefined : true);
      assert.ok(second.basedOnRunIds.includes(writer._id));
      const pins = await f.collection('run_helper_pins').findOne({ runId: second.writerRunId });
      assert.deepEqual(pins.helperIds, [note._id]);
      // Lost terminal reply. The journal still looks active but the server
      // has finished. Even a due field must not trigger paid work on resume.
      for (let i = 121; i <= 130; i++) await seed(i);
      assert.ok(stale);
      await fs.writeFile(file, stale);
      const from = f.exchanges.length;
      const resumed = await client.run(['resume']);
      assert.doesNotMatch(resumed, /Refreshing the|will also refresh/);
      assert.ok(!f.exchanges.slice(from).some((row) => row.path.includes('/helpers/')));
      assert.equal(await f.collection('subfield_helpers').countDocuments(), 2);
    },
    {
      helpers: true,
      wallClock: true,
      // The helper A/B test's coin, fixed before the API starts (its research routes keep a copy of the store): this
      // run is given its helper (`pinned`), as the server's own tests fix it.
      async beforeSeed({ store }) {
        store.helperArm = () => 'pinned';
      },
    }
  );
});
