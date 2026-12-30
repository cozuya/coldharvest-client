import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { COMMANDS, parseArguments, type Command } from '../src/args.ts';
import type { CliContext } from '../src/context.ts';
import { presentHelp } from '../src/presenter.ts';
import { LOCAL_DEVELOPMENT, releaseProfile } from '../src/profile.ts';

function command(argv: string[]): Command {
  const result = parseArguments(argv);
  assert.equal(result.ok, true, result.ok ? '' : result.message);
  return (result as { command: Command }).command;
}

function usageError(argv: string[]): string {
  const result = parseArguments(argv);
  assert.equal(result.ok, false, `expected a usage error for ${JSON.stringify(argv)}`);
  return (result as { message: string }).message;
}

test('bare invocation, help, and version need no command handler', () => {
  assert.deepEqual(command([]), { kind: 'welcome' });
  for (const flag of ['--help', '-h', 'help']) assert.deepEqual(command([flag]), { kind: 'help' });
  assert.deepEqual(command(['help', 'go']), { kind: 'help' });
  for (const flag of ['--version', '-v']) assert.deepEqual(command([flag]), { kind: 'version' });
  for (const name of ['login', 'go', 'alias', 'verify']) assert.deepEqual(command([name, '--help']), { kind: 'help' });
});

test('go accepts zero or one results path exactly as supplied', () => {
  assert.deepEqual(command(['go']), { kind: 'go', path: null });
  for (const path of ['./results/example', '../research/example', '.', 'math', 'with space/dir', '-']) {
    assert.deepEqual(command(['go', path]), { kind: 'go', path });
  }
  assert.deepEqual(command(['go', '--', '-dash-dir']), { kind: 'go', path: '-dash-dir' });
  assert.match(usageError(['go', 'a', 'b']), /at most one results path/);
  assert.match(usageError(['go', '']), /non-empty results path/);
  assert.match(usageError(['go', '--path', 'x']), /Unknown option for `go`/);
});

test('go takes a one-off selection of work types and fields, each option repeatable', () => {
  assert.deepEqual(command(['go', '--field', 'graph-theory', '--work-type=open_problem', 'out', '--field=physics']), {
    kind: 'go',
    path: 'out',
    workTypes: ['open_problem'],
    fields: ['graph-theory', 'physics'],
  });
  // Only what was given is present; a key named twice is one key; a key is taken exactly as given.
  assert.deepEqual(command(['go', '--field', 'a', '--field', 'a', '--field', ' A ']), {
    kind: 'go',
    path: null,
    fields: ['a', ' A '],
  });
  assert.deepEqual(command(['go', '--field', '--work-type']), { kind: 'go', path: null, fields: ['--work-type'] });
  assert.deepEqual(command(['go', '--', '--field']), { kind: 'go', path: '--field' });
  assert.match(usageError(['go', '--field']), /`go --field` needs a key/);
  assert.match(usageError(['go', '--work-type=']), /`go --work-type` needs a key/);
  assert.match(usageError(['go', `--field=${'k'.repeat(201)}`]), /at most 200 characters/);
  assert.match(usageError(['go', '--fields', 'a']), /Unknown option for `go`/);
  const many = (count: number) => Array.from({ length: count }, (_, i) => ['--field', `f${i}`]).flat();
  assert.equal((command(['go', ...many(100)]) as unknown as { fields: string[] }).fields.length, 100);
  assert.match(usageError(['go', ...many(101)]), /accepts --field at most 100 times/);
  // No other command takes the selection.
  for (const name of ['run', 'target', 'resume', 'seed', 'setup'])
    assert.match(usageError([name, '--field', 'a']), /Unknown option/);
  assert.match(usageError(['go', '--discipline=math']), /Unknown option/);
});

test('login is a single command with no arguments', () => {
  assert.deepEqual(command(['login']), { kind: 'login' });
  assert.match(usageError(['login', 'extra']), /takes no arguments/);
});

test('alias requires exactly one known action', () => {
  for (const action of ['install', 'remove', 'status'] as const) {
    assert.deepEqual(command(['alias', action]), { kind: 'alias', action });
  }
  for (const argv of [['alias'], ['alias', 'install', 'extra'], ['alias', 'force']]) {
    assert.match(usageError(argv), /install, status, or remove/);
  }
});

test('novelty accepts one explicit subscription provider before or after the selector', () => {
  for (const flags of [
    ['--formalizer', 'anthropic', 'CH-40'],
    ['CH-40', '--formalizer=anthropic'],
  ])
    assert.deepEqual(command(['novelty', ...flags, '--yes']), {
      kind: 'novelty',
      selector: 'CH-40',
      yes: true,
      formalizer: 'anthropic',
    });
  for (const bad of [['--formalizer'], ['--formalizer', 'other'], ['--formalizer=openai', '--formalizer=anthropic']])
    assert.match(usageError(['novelty', ...bad]), /--formalizer/);
});

test('novelty and publish draft accept the short selectors printed in hints', () => {
  assert.deepEqual(command(['novelty', '9ef0e008', '--yes']), { kind: 'novelty', selector: '9ef0e008', yes: true });
  assert.deepEqual(command(['publish', 'draft', '9ef0e008']), { kind: 'publish', draftAttemptId: '9ef0e008' });
  assert.deepEqual(command(['publish', 'draft', 'ch-133']), { kind: 'publish', draftAttemptId: 'CH-133' });
  assert.match(usageError(['novelty', '9ef0e00']), /Usage: novelty/);
  // 0.1.10 (the owner's CH-55532): publish takes the same selectors as verify and novelty.
  assert.deepEqual(command(['publish', 'ch-55532']), { kind: 'publish', selector: 'CH-55532' });
  assert.deepEqual(command(['publish', '9ef0e008', '--formalizer', 'openai']), {
    kind: 'publish',
    selector: '9ef0e008',
    formalizer: 'openai',
  });
  assert.deepEqual(command(['publish', '--all']), { kind: 'publish', all: true });
  assert.match(usageError(['publish', 'CH-1', '--all']), /--all` lists every result/);
  assert.match(usageError(['publish', 'CH-1', 'CH-2']), /publish <CH-number, attempt ID or prefix>/);
  assert.match(usageError(['publish', 'draft']), /publish draft <CH-number/);
  assert.match(usageError(['publish', 'nope']), /Usage: publish|publish <CH-number/);
});
test('verify takes an optional exact catalog label or attempt ID and --yes', () => {
  const attemptId = '00000000-0000-4000-8000-0000000000ab';
  assert.deepEqual(command(['verify']), { kind: 'verify', selector: null, yes: false });
  assert.deepEqual(command(['verify', 'ch-40', '--yes']), { kind: 'verify', selector: 'CH-40', yes: true });
  assert.deepEqual(command(['verify', attemptId]), { kind: 'verify', selector: attemptId, yes: false });
  // #67 H03: `sync` writes or rebuilds the latest attempt's results folder.
  assert.deepEqual(command(['sync']), { kind: 'sync', path: null });
  assert.deepEqual(command(['sync', '--path', 'here']), { kind: 'sync', path: 'here' });
  assert.match(usageError(['sync', 'extra']), /takes no positional arguments/);
  // #106: relocation names the Linux folder that becomes the attempt's own.
  assert.deepEqual(command(['sync', '--path', 'here', '--relocate']), { kind: 'sync', path: 'here', relocate: true });
  assert.match(usageError(['sync', '--relocate']), /sync --path <directory> --relocate/);
  assert.match(usageError(['sync', '--path', 'a', '--relocate', '--relocate']), /--relocate only once/);
  assert.match(usageError(['go', '--relocate']), /Unknown option/);
  // #157 D: --choose asks which ranked candidate to start; only go takes it.
  assert.deepEqual(command(['go', '--choose', 'out']), { kind: 'go', path: 'out', choose: true });
  assert.deepEqual(command(['go', 'out']), { kind: 'go', path: 'out' });
  assert.match(usageError(['go', '--choose', '--choose']), /--choose only once/);
  assert.match(usageError(['run', 'CH-1', '--choose']), /Unknown option/);
  for (const name of ['setup', 'logout', 'update']) assert.deepEqual(command([name]), { kind: name });
  assert.match(usageError(['update', '0.1.33']), /takes no arguments/);
  assert.match(usageError(['verify', '1', '2']), /Usage: verify/);
  // HW-C2: a public run number selects another participant's result; HB31: for novelty too.
  assert.deepEqual(command(['verify', '123']), { kind: 'verify', selector: '123', yes: false });
  assert.deepEqual(command(['novelty', '123', '--yes']), { kind: 'novelty', selector: '123', yes: true });
  assert.match(usageError(['verify', '0123']), /Usage: verify/);
  assert.match(
    usageError(['novelty', '0123']),
    /Usage: novelty \[CH-number, attempt ID or prefix, run number or result ID\]/
  );
  assert.match(usageError(['verify', '--yes']), /Usage: verify/);
  assert.match(usageError(['verify', 'CH-40', '--yes', '--yes']), /only once/);
  assert.match(usageError(['verify', '--path=']), /Unknown option/);

  assert.match(usageError(['setup', '--path', 'x']), /Unknown option/);
  // #179: a hidden `setup --recheck` probes the plan's preferred models again; no other command takes it.
  assert.deepEqual(command(['setup', '--recheck']), { kind: 'setup', recheck: true });
  assert.match(usageError(['setup', '--recheck', '--recheck']), /--recheck only once/);
  assert.match(usageError(['logout', '--recheck']), /Unknown option/);
  assert.match(usageError(['check', '--recheck']), /Unknown option/);
});

test('run takes exactly one catalog number or canonical problem ID, validated before any service call', () => {
  assert.deepEqual(command(['run', '7']), { kind: 'run', problem: { kind: 'number', problemNo: 7 }, fresh: false });
  // RC1: --yes answers "Run anyway?", once.
  assert.deepEqual(command(['run', 'CH-7', '--yes']), {
    kind: 'run',
    problem: { kind: 'number', problemNo: 7 },
    fresh: false,
    yes: true,
  });
  assert.match(usageError(['run', '7', '--yes', '--yes']), /only once/);
  const id = '00000000-0000-4000-8000-0000000000ab';
  assert.deepEqual(command(['run', id]), { kind: 'run', problem: { kind: 'id', problemId: id }, fresh: false });
  assert.deepEqual(command(['run', '--', '12']), {
    kind: 'run',
    problem: { kind: 'number', problemNo: 12 },
    fresh: false,
  });
  // The preview's own `CH-<n>` label names the same problem.
  assert.deepEqual(command(['run', 'CH-7']), { kind: 'run', problem: { kind: 'number', problemNo: 7 }, fresh: false });
  for (const argv of [
    ['run'],
    ['run', 'CH-07'],
    ['run', 'CH-'],
    ['run', '0'],
    ['run', '07'],
    ['run', id.toUpperCase()],
    ['run', '99999999999999999'],
    ['run', '7', '8'],
    ['run', ''],
  ])
    assert.match(usageError(argv), /exactly one problem: its catalog number/, argv.join(' '));
  // `--fresh` asks for an attempt without the earlier findings; it is accepted anywhere, once, and only by run.
  for (const argv of [
    ['run', '7', '--fresh'],
    ['run', '--fresh', 'CH-7'],
  ])
    assert.deepEqual(command(argv), { kind: 'run', problem: { kind: 'number', problemNo: 7 }, fresh: true });
  assert.match(usageError(['run', '7', '--fresh', '--fresh']), /accepts --fresh only once/);
  assert.match(usageError(['run', '--fresh']), /exactly one problem: its catalog number/);
  assert.match(usageError(['run', '7', '--', '--fresh']), /exactly one problem: its catalog number/);
  assert.match(usageError(['go', '--fresh']), /Unknown option/);
  assert.match(usageError(['target', '--fresh']), /Unknown option/);
  assert.match(usageError(['run', '7', '--continue']), /Unknown option/);
  assert.match(usageError(['run', '-1']), /Unknown option/);
});

test('--help does not hide surplus or invalid arguments', () => {
  for (const argv of [
    ['login', '--help', 'extra'],
    ['login', 'extra', '--help'],
    ['go', 'a', 'b', '--help'],
    ['go', '', '--help'],
    ['alias', 'bogus', '--help'],
    ['alias', 'install', 'extra', '-h'],
    ['run', '1', '2', '--help'],
    ['verify', '--path=', '--help'],
    ['setup', '--help', '--bogus'],
  ]) {
    usageError(argv);
  }
  for (const argv of [
    ['run', '--help'],
    ['alias', '-h'],
    ['go', './x', '--help'],
    ['verify', 'CH-1', '--help'],
  ]) {
    assert.deepEqual(command(argv), { kind: 'help' }, argv.join(' '));
  }
});

test('unknown commands, options, and surplus arguments are usage errors', () => {
  assert.match(usageError(['not-a-command']), /Unknown command: "not-a-command"/);
  assert.match(usageError(['--bogus']), /Unknown option: "--bogus"/);
  assert.match(usageError(['--version', 'extra']), /Unexpected arguments/);
  assert.match(usageError(['help', 'nonsense']), /Unexpected arguments/);
});

test('usage errors never echo terminal control sequences', () => {
  const message = usageError(['\u001b[31mred\u001b[0m']);
  assert.equal(message.includes('\u001b'), false);
  assert.match(message, /\[31mred\[0m/);
});

test('resume is latest-only and takes neither an ID nor a path', () => {
  assert.deepEqual(command(['resume']), { kind: 'resume' });
  // U1c: --now resumes a usage pause before the stated reset.
  assert.deepEqual(command(['resume', '--now']), { kind: 'resume', now: true });
  for (const args of [['x'], ['--path', '.'], ['--path=.'], ['x', '--help'], ['--now', '--now'], ['--now', 'x']]) {
    usageError(['resume', ...args]);
  }
});

test('close takes no selector or automatic confirmation', () => {
  assert.deepEqual(command(['close']), { kind: 'close' });
  for (const args of [['CH-1'], ['--yes'], ['--path', '.']]) usageError(['close', ...args]);
});

test('hidden admin seed accepts only a bounded positive integer count', () => {
  for (const count of [1, 5, 100]) assert.deepEqual(command(['seed', String(count)]), { kind: 'seed', count });
  for (const args of [[], ['0'], ['-1'], ['01'], ['1.5'], ['1e2'], ['101'], ['9007199254740993'], ['5', 'x']]) {
    usageError(['seed', ...args]);
  }
  assert.deepEqual(command(['seed', '--help']), { kind: 'help' });
});

test('R2: hidden admin recritique takes exactly one result revision ID and no options', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  assert.deepEqual(command(['admin', 'recritique', id]), { kind: 'recritique', resultRevisionId: id });
  for (const args of [
    [],
    ['recritique'],
    ['recritique', 'not-an-id'],
    ['recritique', id, 'extra'],
    ['critique', id],
    ['recritique', id, '--yes'],
    ['recritique', id, '--fresh'],
  ])
    assert.match(usageError(['admin', ...args]), /admin recritique <result revision ID>|Unknown option/);
});

test('go-v2.46: run takes one --hint and one --hint-file; no other command takes either', () => {
  const problem = { kind: 'number', problemNo: 7 };
  assert.deepEqual(command(['run', '7', '--hint', 'Try induction on n.']), {
    kind: 'run',
    problem,
    fresh: false,
    hint: { text: 'Try induction on n.', file: null },
  });
  assert.deepEqual(command(['run', '--hint-file=notes.md', 'CH-7', '--hint=See the notes.', '--fresh']), {
    kind: 'run',
    problem,
    fresh: true,
    hint: { text: 'See the notes.', file: 'notes.md' },
  });
  assert.match(usageError(['run', '7', '--hint', 'a', '--hint', 'b']), /accepts --hint only once/);
  assert.match(usageError(['run', '7', '--hint-file', 'a', '--hint-file=b']), /accepts --hint-file only once/);
  assert.match(usageError(['run', '7', '--hint', '  ']), /needs the hint text/);
  assert.match(usageError(['run', '7', '--hint-file']), /needs a file path/);
  assert.match(usageError(['run', '7', '--hint', '--fresh']), /needs the hint text/);
  assert.match(usageError(['run', '7', '--hint-file', '--help']), /needs a file path/);
  assert.match(usageError(['run', '7', '--hint', '-h']), /needs the hint text/);
  assert.deepEqual(command(['run', '7', '--hint=--fresh is not wanted']), {
    kind: 'run',
    problem,
    fresh: false,
    hint: { text: '--fresh is not wanted', file: null },
  });
  for (const first of ['go', 'target', 'resume', 'novelty'])
    assert.match(usageError([first, '--hint', 'x']), /Unknown option/);
});

test('go-v2.66: verify takes one --hint and one --hint-file, and never with --proof', () => {
  assert.deepEqual(command(['verify', 'ch-7', '--hint', 'Induct on n.']), {
    kind: 'verify',
    selector: 'CH-7',
    yes: false,
    hint: { text: 'Induct on n.', file: null },
  });
  assert.deepEqual(command(['verify', '--hint-file=notes.md', 'CH-7', '--yes']), {
    kind: 'verify',
    selector: 'CH-7',
    yes: true,
    hint: { text: null, file: 'notes.md' },
  });
  assert.match(usageError(['verify', 'CH-7', '--hint', 'a', '--hint=b']), /`verify` accepts --hint only once/);
  assert.match(usageError(['verify', 'CH-7', '--hint', '--yes']), /`verify --hint` needs the hint text/);
  assert.match(usageError(['verify', 'CH-7', '--hint-file']), /`verify --hint-file` needs a file path/);
  const proof = ['--proof', 'Main.lean', '--proof', 'Verification.lean'];
  assert.match(
    usageError(['verify', 'CH-7', ...proof, '--hint', 'x']),
    /A supplied proof is checked without a hint: leave out --hint\./
  );
  assert.match(usageError(['verify', 'CH-7', '--hint-file', 'n.md', ...proof]), /leave out --hint-file\./);
});

test('#189: go takes repeatable --subfield keys spelled <field>.<subfield>, and only go does', () => {
  assert.deepEqual(
    command([
      'go',
      '--field',
      'mathematics',
      '--field',
      'physics',
      '--subfield',
      'mathematics.combinatorics',
      '--subfield=computer-science.graph-algorithms',
    ]),
    {
      kind: 'go',
      path: null,
      fields: ['mathematics', 'physics'],
      subfields: ['mathematics.combinatorics', 'computer-science.graph-algorithms'],
    }
  );
  assert.deepEqual(
    command(['go', '--subfield', 'mathematics.combinatorics', '--subfield', 'mathematics.combinatorics']),
    {
      kind: 'go',
      path: null,
      subfields: ['mathematics.combinatorics'],
    }
  );
  assert.match(usageError(['go', '--subfield']), /`go --subfield` needs a key/);
  for (const key of [
    'combinatorics',
    'Mathematics.combinatorics',
    'mathematics.',
    '.combinatorics',
    'math..x',
    'a.b.c',
  ])
    assert.match(usageError(['go', '--subfield', key]), /takes a key such as mathematics\.combinatorics/, key);
  const many = (count: number) => Array.from({ length: count }, (_, i) => ['--subfield', `mathematics.s${i}`]).flat();
  assert.equal((command(['go', ...many(100)]) as unknown as { subfields: string[] }).subfields.length, 100);
  assert.match(usageError(['go', ...many(101)]), /accepts --subfield at most 100 times/);
  for (const name of ['run', 'target', 'resume', 'seed', 'setup'])
    assert.match(usageError([name, '--subfield', 'mathematics.combinatorics']), /Unknown option/);
});

test('#192: go takes --yes, --accept-terms and --json once each, and only go takes the last two', () => {
  assert.deepEqual(command(['go', '--accept-terms', '--yes', '--json', 'out']), {
    kind: 'go',
    path: 'out',
    yes: true,
    acceptTerms: true,
    json: true,
  });
  for (const flag of ['--yes', '--accept-terms', '--json']) assert.match(usageError(['go', flag, flag]), /only once/);
  for (const name of ['run', 'setup', 'login', 'resume'])
    for (const flag of ['--accept-terms', '--json']) usageError([name, flag]);
  // The person's provider choice, repeatable; a repeat adds nothing.
  assert.deepEqual(
    command(['go', '--yes', '--provider', 'anthropic', '--provider=openai', '--provider', 'anthropic']),
    {
      kind: 'go',
      path: null,
      yes: true,
      providers: ['anthropic', 'openai'],
    }
  );
  for (const bad of [['--provider'], ['--provider', 'gemini'], ['--provider=']]) usageError(['go', ...bad]);
  // go-v2.63: `run` and `verify` name the providers they use too; nothing else takes them.
  assert.deepEqual(command(['run', 'CH-1', '--provider', 'openai']), {
    kind: 'run',
    problem: { kind: 'number', problemNo: 1 },
    fresh: false,
    providers: ['openai'],
  });
  assert.deepEqual(command(['verify', 'CH-1', '--provider=anthropic', '--yes']), {
    kind: 'verify',
    selector: 'CH-1',
    yes: true,
    providers: ['anthropic'],
  });
  assert.match(usageError(['run', 'CH-1', '--provider', 'gemini']), /A run provider is openai or anthropic\./);
  assert.match(
    usageError(['verify', 'CH-1', '--provider', 'openai', '--formalizer', 'anthropic']),
    /A verify --formalizer is one of the providers named with --provider\./
  );
  for (const name of ['novelty', 'publish', 'setup', 'login', 'resume']) usageError([name, '--provider', 'openai']);
});

test('#192: help documents non-interactive use; nothing offers --accept-terms as a command to run', () => {
  // The owner's rule (2026-12-16): the options for scripts, CI and coding agents are documented, and only the person
  // running ColdHarvest accepts its terms. The consent stops' own output is checked in the coupled #192 test.
  const runsAcceptTerms = /(?:\bch|\bcoldharvest(?:@\S+)?) go\b[^\n]*--accept-terms/;
  for (const profile of [LOCAL_DEVELOPMENT, releaseProfile('https://coldharvest.example')]) {
    let help = '';
    const sink = { write: (text: string) => void (help += text) };
    presentHelp({
      invocationCwd: null,
      commandName: 'ch',
      version: '0.0.0-test',
      profile,
      env: { NO_COLOR: '1' },
      stdout: sink,
      stderr: sink,
    } as unknown as CliContext);
    for (const option of [
      '--yes',
      '--json',
      '--accept-terms',
      '--provider',
      '--no-wait',
      '--novelty',
      '--no-novelty',
      '--verify',
      '--no-verify',
    ])
      assert.ok(help.includes(option), option);
    assert.doesNotMatch(help, runsAcceptTerms);
    // #192 W8b: `verify --proof` is in help; `--declaration` stays out of it.
    assert.match(help, /verify <CH-number or attempt ID> --proof MAIN\.lean --proof Verification\.lean \[--yes\]/);
    assert.doesNotMatch(help, /--declaration/);
  }
  for (const readme of ['README.md', 'npm/README.md']) {
    const text = readFileSync(new URL(`../${readme}`, import.meta.url), 'utf8');
    assert.match(text, /## Non-interactive use/, readme);
    assert.match(text, /### From a web agent/, readme);
    assert.doesNotMatch(text, runsAcceptTerms, readme);
  }
  const malformed = [
    ['--unknown'],
    ['one', 'two', 'three'],
    ['--fresh'],
    ['--all'],
    ['--now'],
    ['--doi'],
    ['--help', 'x'],
  ];
  for (const name of COMMANDS)
    for (const extra of malformed) {
      const result = parseArguments([name, ...extra]);
      if (result.ok) continue;
      assert.doesNotMatch(result.message, /--accept-terms|--declaration/, `${name} ${extra.join(' ')}`);
    }
});

test('#179: verify --again redoes one named result, with the options any check takes', () => {
  assert.deepEqual(command(['verify', 'ch-40', '--again']), {
    kind: 'verify',
    selector: 'CH-40',
    yes: false,
    again: true,
  });
  assert.deepEqual(
    command([
      'verify',
      'abcdef01',
      '--again',
      '--proof=Main.lean',
      '--proof=Verification.lean',
      '--provider',
      'anthropic',
      '--yes',
    ]),
    {
      kind: 'verify',
      selector: 'abcdef01',
      yes: true,
      providers: ['anthropic'],
      proof: ['Main.lean', 'Verification.lean'],
      again: true,
    }
  );
  assert.ok(!('again' in command(['verify', 'CH-40'])));
  const usage = /^Usage: verify <CH-number or attempt ID> --again$/;
  assert.match(usageError(['verify', '--again']), usage);
  assert.match(usageError(['verify', 'CH-40', '--again', '--again']), /accepts --again only once/);
  for (const other of [['novelty', 'CH-40'], ['run', 'CH-40'], ['go']])
    assert.match(usageError([...other, '--again']), /Unknown option/);
});

test('#192 W8b: verify --proof takes the main file and its Verification.lean for one named result', () => {
  assert.deepEqual(
    command(['verify', 'ch-40', '--proof', 'work/Kourovka1478.lean', '--proof=work/Verification.lean', '--yes']),
    {
      kind: 'verify',
      selector: 'CH-40',
      yes: true,
      proof: ['work/Kourovka1478.lean', 'work/Verification.lean'],
    }
  );
  assert.deepEqual(
    command([
      'verify',
      'CH-40',
      '--proof',
      'Verification.lean',
      '--proof',
      'Main.lean',
      '--declaration',
      'Formation.main',
    ]),
    {
      kind: 'verify',
      selector: 'CH-40',
      yes: false,
      proof: ['Verification.lean', 'Main.lean'],
      declaration: 'Formation.main',
    }
  );
  const files = ['--proof', 'Main.lean', '--proof', 'Verification.lean'];
  assert.deepEqual(command(['verify', 'CH-40', ...files, '--citations', 'work/citations.json']), {
    kind: 'verify',
    selector: 'CH-40',
    yes: false,
    proof: ['Main.lean', 'Verification.lean'],
    citations: 'work/citations.json',
  });
  assert.match(usageError(['verify', 'CH-40', '--citations', 'c.json']), /verify --citations goes with --proof/);
  assert.match(usageError(['verify', 'CH-40', ...files, '--citations', 'c.txt']), /--citations needs a JSON file/);
  assert.match(
    usageError(['verify', 'CH-40', ...files, '--citations=a.json', '--citations=b.json']),
    /--citations only once/
  );
  const twoFiles = /verify --proof takes two files: the main Lean file with the proof, and its Verification\.lean/;
  assert.match(usageError(['verify', 'CH-40', '--proof', 'Main.lean']), twoFiles);
  assert.match(usageError(['verify', 'CH-40', '--proof', 'Main.lean', '--proof', 'Other.lean']), twoFiles);
  assert.match(
    usageError(['verify', 'CH-40', '--proof', 'a/Verification.lean', '--proof', 'b/Verification.lean']),
    twoFiles
  );
  // `\\` is part of a file name here, as the command reads it: never a Verification.lean the command would not find.
  assert.match(usageError(['verify', 'CH-40', '--proof', 'Main.lean', '--proof', 'work\\Verification.lean']), twoFiles);
  assert.match(usageError(['verify', 'CH-40', '--proof', 'Main.txt']), /verify --proof needs a Lean file/);
  assert.match(usageError(['verify', 'CH-40', '--proof', '--yes']), /verify --proof needs a Lean file/);
  assert.match(
    usageError(['verify', '--proof', 'Main.lean', '--proof', 'Verification.lean']),
    /Usage: verify <CH-number or attempt ID> --proof MAIN\.lean --proof Verification\.lean/
  );
  assert.match(
    usageError(['verify', 'CH-40', '--proof', 'Main.lean', '--proof', 'Verification.lean', '--formalizer', 'openai']),
    /A supplied proof is checked without a formalizer/
  );
  assert.match(usageError(['verify', 'CH-40', '--declaration', 'Main.thm']), /verify --declaration goes with --proof/);
  assert.match(
    usageError(['verify', 'CH-40', '--proof', 'M.lean', '--proof', 'Verification.lean', '--declaration', '../x']),
    /verify --declaration needs the Lean name/
  );
  for (const name of ['novelty', 'publish', 'run', 'go']) usageError([name, '--proof', 'Main.lean']);
});
