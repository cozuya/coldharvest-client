import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { researchFixtures, fixtureId } from '@coldharvest/contracts/go-v1/fixtures';
import { candidateSchema } from '@coldharvest/contracts/go-v1';
import { LocalUi } from '../src/ui/local.ts';
import { SelectionUi } from '../src/ui/selection.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';

function plain() {
  let output = '';
  const ui = new LocalUi({
    invocationCwd: '/tmp',
    commandName: 'ch',
    version: '0.0.0-dev.0',
    profile: LOCAL_DEVELOPMENT,
    env: {},
    stdout: {
      write: (text) => {
        output += text;
      },
    },
    stderr: {
      write: (text) => {
        output += text;
      },
    },
  });
  return { ui, output: () => output };
}
test('non-TTY search continuation stops without a prompt or implicit budget extension', async () => {
  const f = plain();
  assert.equal(await f.ui.continueSearch(new AbortController().signal), false);
  assert.equal(f.output(), '');
});
test('target card retains full technical/lay criteria and escapes terminal controls without confirmation text', async () => {
  const shared = await researchFixtures();
  const card = {
    problemId: fixtureId(900),
    versionId: fixtureId(901),
    problemNo: 1,
    candidate: candidateSchema.parse(shared.candidate),
  };
  card.candidate.statement = 'Technical detail '.repeat(1000) + 'END_OF_STATEMENT';
  card.candidate.layExplanation = 'Lay explanation '.repeat(500) + 'END_OF_LAY';
  card.candidate.resolutionCriteria = 'Exact criterion '.repeat(500) + 'END_OF_CRITERION';
  card.candidate.title = 'Synthetic\x1b[31m target\rFORGED';
  const f = plain();
  await new SelectionUi(f.ui).event({ kind: 'selected', card, providers: ['anthropic'] });
  for (const ending of ['END_OF_STATEMENT', 'END_OF_LAY', 'END_OF_CRITERION']) assert(f.output().includes(ending));
  assert(!/[\x1b\r]/.test(f.output()));
  assert.match(
    f.output(),
    /No credible exact-scope resolution found in the bounded checked sources\. This permits an attempt; it does not certify novelty or open status\. Starting the initial solve with Anthropic now\./
  );
  assert(!/Press Enter|Accept target|Continue\?/.test(f.output()));
});
const hasScript = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;
for (const choice of ['stop', 'continue'] as const)
  test(`real Clack TTY search choice: ${choice}`, {
    timeout: 15000,
    skip: !hasScript && 'needs util-linux script',
  }, async () => {
    const helper = fileURLToPath(new URL('./helpers/selection-prompt.mts', import.meta.url));
    const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    const child = spawn(
      'script',
      ['-qefc', `stty cols 100 rows 30; exec ${quote(process.execPath)} ${quote(helper)}`, '/dev/null'],
      {
        env: { ...process.env, TERM: 'xterm', CI: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    let text = '',
      sent = false;
    child.stdout.on('data', (bytes) => {
      text += String(bytes);
      if (!sent && text.includes('Search up to three more candidates?') && text.includes('Continue')) {
        sent = true;
        child.stdin.write(choice === 'stop' ? '\r' : '\x1b[B\r');
      }
    });
    child.stderr.on('data', (bytes) => {
      text += String(bytes);
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 10000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      assert.equal(code, 0, text);
      assert.match(text, new RegExp(`CHOICE:${choice}`));
    } finally {
      clearTimeout(timer);
      child.stdin.end();
      if (child.exitCode === null) child.kill('SIGTERM');
    }
  });

for (const verdict of ['check_incomplete', 'prior_resolution_found'] as const)
  test(`selected retained work with ${verdict} does not announce new solving`, async () => {
    const shared = await researchFixtures();
    const f = plain();
    await new SelectionUi(f.ui).event({
      kind: 'selected',
      providers: ['openai', 'anthropic'],
      card: {
        problemId: fixtureId(900),
        versionId: fixtureId(901),
        problemNo: 1,
        candidate: candidateSchema.parse(shared.candidate),
      },
      noveltyStanding: { verdict, timing: { recordedAt: '2026-10-01T12:00:00.000Z' } } as any,
    });
    assert.match(
      f.output(),
      /Recovering issued work and required critiques. New solving waits for a fresh novelty pass/
    );
    assert.doesNotMatch(f.output(), /Starting the initial solve|No credible exact-scope resolution/);
  });
