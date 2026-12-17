// Server #51 (#50 B07): the registry questions of `setup`, on a real pseudo-terminal. A first setup starts
// from the defaults; a re-setup starts from what was stored, and the participant changes it with the keys.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { keys, runInPty } from './helpers/pty.mts';

const href = (file: string) => JSON.stringify(pathToFileURL(path.resolve(file)).href);
const script = `import { LocalUi } from ${href('src/ui/local.ts')};
import { LOCAL_DEVELOPMENT } from ${href('src/profile.ts')};
const ui = new LocalUi({ invocationCwd: process.cwd(), commandName: 'ch', version: 'test', profile: LOCAL_DEVELOPMENT, env: { TERM: 'xterm', NO_COLOR: '1' }, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
const [question, options, initial] = JSON.parse(process.argv.at(-1));
const ask = await ui.setupPrompts(new AbortController().signal);
const chosen = await ask.select(question, options, initial);
await ui.line('CHOSEN=' + JSON.stringify(chosen));
await ui.close();
`;
test('attempt choices use Clack colours and update a separate detail when moving the cursor', {
  skip: process.platform === 'win32',
}, () => {
  const picker = `delete process.env.NO_COLOR;
process.env.TERM = 'xterm-256color';
process.env.FORCE_COLOR='1';
delete process.env.ACCESSIBLE;
const { LocalUi }=await import(${href('src/ui/local.ts')});
const { LOCAL_DEVELOPMENT }=await import(${href('src/profile.ts')});
const ui=new LocalUi({invocationCwd:process.cwd(),commandName:'ch',version:'test',profile:LOCAL_DEVELOPMENT,env:{TERM:process.env.TERM},stdin:process.stdin,stdout:process.stdout,stderr:process.stderr});
const chosen=await ui.choose('Choose one',[
 {value:'a',label:'CH-1 · One',hint:'History of one'},
 {value:'b',label:'CH-2 · Two',hint:'History of two'}
],'a',new AbortController().signal).catch(error=>error.name);
await ui.line('CHOSEN='+chosen);
await ui.close();`;
  const raw = runInPty(picker, [], 'History of one', [keys('\x1b[B'), { ...keys('\r'), wait: 'History of two' }]);
  const text = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replaceAll('\r', '');
  assert.match(text, /CH-1 · One[\s\S]*CH-2 · Two[\s\S]*History of one[\s\S]*History of two[\s\S]*CHOSEN=b/);
  assert.match(raw, /\x1b\[36m/);
  assert.match(raw, /\x1b\[32m/);
  const cancel = runInPty(picker, [], 'History of one', [keys('\x1b')]);
  assert.match(cancel, /CHOSEN=AbortError/);
});

test('a short terminal keeps a wrapped attempt ID and question visible while the cursor moves', {
  skip: process.platform === 'win32',
}, () => {
  const source = `import { LocalUi } from ${href('src/ui/local.ts')};
import { LOCAL_DEVELOPMENT } from ${href('src/profile.ts')};
Object.assign(process.stdout,{columns:48,rows:11});
const ui=new LocalUi({invocationCwd:process.cwd(),commandName:'ch',version:'test',profile:LOCAL_DEVELOPMENT,env:{TERM:'xterm'},stdin:process.stdin,stdout:process.stdout,stderr:process.stderr});
const choices=['a','b'].map(key=>({
 value:key,
 label:'CH-55532 · Kourovka Notebook 17.80 · 2026-12-15 · 12345678-1234-1234-1234-12345678901'+key,
 hint:'Solved as stated · Last check 2026-12-15 · No earlier record found (sources seen as search results or page summaries, not full texts).'
}));
const chosen=await ui.choose('Which result should we search for in earlier work?',choices,'a',new AbortController().signal);
await ui.line('CHOSEN='+chosen);
await ui.close();`;
  const raw = runInPty(source, [], 'Enter Confirm', [keys('\x1b[B'), { ...keys('\r'), wait: '12345678901b' }]);
  const text = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replaceAll('\r', '');
  const initial = text.split('Enter Confirm')[0]!.split('ColdHarvest — LOCAL DEVELOPMENT').at(-1)!.trim();
  assert.match(initial, /Which result[\s\S]*earlier[\s\S]*12345678901a/);
  assert.ok(initial.split('\n').length < 11, initial);
  assert.match(text, /CHOSEN=b/);
});

const fields = [
  { value: '*', label: 'All fields' },
  { value: 'mathematics', label: 'Mathematics' },
  { value: 'combinatorics', label: 'Mathematics › Combinatorics' },
  { value: 'physics', label: 'Physics' },
];
const access = [
  { value: 'anthropic:subscription', label: 'Anthropic subscription' },
  { value: 'openai:subscription', label: 'OpenAI subscription' },
  { value: 'openai:api_key', label: 'OpenAI API key' },
];
const down = '\x1b[B';
function ask(question: string, options: object[], initial: string[], input: string, ready: string) {
  const transcript = runInPty(script, [JSON.stringify([question, options, initial])], ready, [keys(input)])
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replaceAll('\r', '');
  const chosen = /CHOSEN=(\[.*\])/.exec(transcript);
  assert.ok(chosen, transcript);
  return { transcript, chosen: JSON.parse(chosen[1]!) as string[] };
}

test('a first setup offers the registries with the defaults preselected', {
  skip: process.platform === 'win32',
}, () => {
  // Fields (#157): "All fields" is checked and the list is hidden; enter keeps it.
  const kept = ask('fields', fields, ['*'], '\r', 'Where should we look by default');
  assert.deepEqual(kept.chosen, ['*']);
  assert.ok(kept.transcript.includes('All fields'));
  // #179: the question says it is the default of `go` alone.
  assert.match(
    kept.transcript,
    /Where should we look by default\?\n.*Used by ch go when it picks a problem\. ch run CH-N is unaffected\./
  );
  assert.match(kept.transcript, /Space Choose individual fields.*Enter Keep all/);
  for (const option of fields.slice(1)) assert.ok(!kept.transcript.includes(option.label), option.label);
  // Unchecking it shows the list with nothing selected: space toggles the row, the arrows move.
  const named = ask('fields', fields, ['*'], ` ${down} ${down}${down} \r`, 'Where should we look by default');
  assert.deepEqual(named.chosen, ['mathematics', 'physics']);
  for (const option of fields) assert.ok(named.transcript.includes(option.label), option.label);
  // With nothing selected enter is refused.
  const none = ask('fields', fields, ['*'], ' \r \r', 'Where should we look by default');
  assert.match(none.transcript, /Select at least one field, or All fields/);
  assert.deepEqual(none.chosen, ['*']);
  // Re-checking selects every field and keeps the list; deselecting one unchecks "All fields" and keeps the rest.
  assert.deepEqual(ask('fields', fields, ['*'], `  ${down} \r`, 'Where should we look by default').chosen, [
    'combinatorics',
    'physics',
  ]);
  // Unchecking it again clears them all.
  const cleared = ask('fields', fields, ['*'], '   \r \r', 'Where should we look by default');
  assert.match(cleared.transcript, /Select at least one field/);
  assert.deepEqual(cleared.chosen, ['*']);
  // Provider access (#157): nothing is preselected for a new participant, and enter is refused until a row is.
  const refused = ask('access', access, [], '\r \r', 'Which providers do you want to use');
  assert.match(refused.transcript, /Select at least one provider access/);
  assert.deepEqual(refused.chosen, ['anthropic:subscription']);
  assert.deepEqual(ask('access', access, [], `${down} \r`, 'Which providers do you want to use').chosen, [
    'openai:subscription',
  ]);
  // One row per provider: selecting the other row of a provider moves the selection to it.
  assert.deepEqual(ask('access', access, [], ` ${down} ${down} \r`, 'Which providers do you want to use').chosen, [
    'anthropic:subscription',
    'openai:api_key',
  ]);
  // A selected row deselects; with none left, enter is refused again.
  const emptied = ask(
    'access',
    access,
    ['openai:subscription'],
    `${down} \r${down} \r`,
    'Which providers do you want to use'
  );
  assert.match(emptied.transcript, /Select at least one provider access/);
  assert.deepEqual(emptied.chosen, ['openai:api_key']);
  // Work types.
  assert.deepEqual(
    ask(
      'workTypes',
      [{ value: 'open_problem', label: 'Open problem' }],
      ['open_problem'],
      '\r',
      'Work type to research'
    ).chosen,
    ['open_problem']
  );
  // Work type (#157): one choice, starting from the stored one.
  const types = [
    { value: 'open_problem', label: 'Open problem' },
    { value: 'refute_claim', label: 'Refute a claim' },
  ];
  assert.deepEqual(ask('workTypes', types, ['refute_claim'], '\r', 'Work type to research').chosen, ['refute_claim']);
  assert.deepEqual(ask('workTypes', types, ['refute_claim'], '\x1b[A\r', 'Work type to research').chosen, [
    'open_problem',
  ]);
});

test('#157: a field list taller than the terminal scrolls with the cursor', {
  skip: process.platform === 'win32',
}, () => {
  const many = [
    { value: '*', label: 'All fields' },
    ...Array.from({ length: 60 }, (_, n) => ({ value: `field-${n + 1}`, label: `Field number ${n + 1}` })),
  ];
  // Up from the first row wraps to the last: it is drawn, the first rows are not, and selecting it works.
  const scrolled = ask('fields', many, ['field-1'], '\x1b[A \r', 'Where should we look by default');
  assert.deepEqual(scrolled.chosen, ['field-1', 'field-60']);
  const last = scrolled.transcript.lastIndexOf('Field number 60');
  assert.ok(last > 0);
  assert.match(scrolled.transcript, /\.\.\./);
});

test('a re-setup starts from the stored selection, and the keys change it', {
  skip: process.platform === 'win32',
}, () => {
  // What was stored is what is selected: enter alone keeps it exactly.
  assert.deepEqual(ask('fields', fields, ['combinatorics'], '\r', 'Where should we look by default').chosen, [
    'combinatorics',
  ]);
  assert.deepEqual(
    ask('access', access, ['anthropic:subscription', 'openai:api_key'], '\r', 'Which providers do you want to use')
      .chosen,
    ['anthropic:subscription', 'openai:api_key']
  );
  // Two stored rows of one provider: the subscription a start uses is kept, never moved to the API key.
  assert.deepEqual(
    ask(
      'access',
      access,
      ['openai:api_key', 'anthropic:subscription', 'openai:subscription'],
      '\r',
      'Which providers do you want to use'
    ).chosen,
    ['openai:subscription', 'anthropic:subscription']
  );
  // The stored order is the answer's order, whatever order the rows are listed in.
  assert.deepEqual(
    ask('access', access, ['openai:subscription', 'anthropic:subscription'], '\r', 'Which providers do you want to use')
      .chosen,
    ['openai:subscription', 'anthropic:subscription']
  );
  // Add a field to the stored one, and drop a stored access.
  assert.deepEqual(
    ask(
      'fields',
      fields,
      ['combinatorics'],
      `${down}${down}${down} \r`,
      'Where should we look by default'
    ).chosen.sort(),
    ['combinatorics', 'physics']
  );
  assert.deepEqual(
    ask('access', access, ['anthropic:subscription', 'openai:api_key'], ' \r', 'Which providers do you want to use')
      .chosen,
    ['openai:api_key']
  );
});

const harnessScript = `import { LocalUi } from ${href('src/ui/local.ts')};
import { LOCAL_DEVELOPMENT } from ${href('src/profile.ts')};
const ui = new LocalUi({ invocationCwd: process.cwd(), commandName: 'ch', version: 'test', profile: LOCAL_DEVELOPMENT, env: { TERM: 'xterm', NO_COLOR: '1' }, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
const ask = await ui.setupPrompts(new AbortController().signal);
const install = await ask.harness.install('openai', { installed: false }, 'npm install --global @openai/codex@0.177.1');
await ui.line('INSTALL=' + JSON.stringify(install));
await ui.close();
`;

test('#134: the harness install question shows the exact command and is never preselected', {
  skip: process.platform === 'win32',
}, () => {
  const run = (input: string) =>
    runInPty(harnessScript, [], 'Install Codex now?', [keys(input)])
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replaceAll('\r', '');
  const declined = run('\r');
  assert.match(declined, /This runs: npm install --global @openai\/codex@0\.177\.1/);
  assert.match(declined, /INSTALL=false/);
  assert.match(run('\x1b[D\r'), /INSTALL=true/);
});

const noticeScript = `import { LocalUi } from ${href('src/ui/local.ts')};
import { LOCAL_DEVELOPMENT } from ${href('src/profile.ts')};
import { ANONYMOUS_NOTICE } from ${href('src/launch/anonymous.ts')};
const ui = new LocalUi({ invocationCwd: process.cwd(), commandName: 'ch', version: 'test', profile: LOCAL_DEVELOPMENT, env: { TERM: 'xterm', NO_COLOR: '1' }, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
const accepted = await ui.acknowledge(ANONYMOUS_NOTICE, new AbortController().signal).catch((error) => error.name);
await ui.line('ACCEPTED=' + JSON.stringify(accepted));
await ui.close();
`;

test('#157: the anonymous notice names the sign-in that works, continues on enter and cancels on escape or No', {
  skip: process.platform === 'win32',
}, () => {
  const run = (login: string, input: string) =>
    runInPty(noticeScript, [login], 'Continue?', [keys(input)])
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replaceAll('\r', '')
      .replace(/[│\n]+/g, ' ')
      .replace(/\s+/g, ' ');
  const accepted = run('npx coldharvest', '\r');
  // The owner's wording, the same however the CLI was launched; it folds in the contribution policy continuing accepts.
  for (const shown of [accepted, run('ch', '\r')])
    assert.match(
      shown,
      /Your runs are public\. Until you sign in they are shown as \"anonymous\": create an account at coldharvest\.io, then run `npx coldharvest login` \(or `coldharvest login` after `npm install -g coldharvest`\)\. Research uses your selected subscription or API access\. Everything a run uses and produces is archived and public by default: its exact prompts and model inputs, any hint or target description you type, findings, ratings, and partial or failed results with their files \(the website does not show the prompts ColdHarvest supplies\)\. Your provider credentials stay on this machine, and no credential is ever uploaded as research\. By continuing, you accept the Terms of Use at coldharvest\.io\/terms and the Privacy Policy at coldharvest\.io\/privacy\./
    );
  assert.match(accepted, /ACCEPTED=true/);
  // Choosing Cancel declines; escape interrupts, as at every other prompt.
  assert.match(run('ch', '\x1b[C\r'), /ACCEPTED=false/);
  assert.match(run('ch', '\x1b'), /ACCEPTED="AbortError"/);
});

const nextScript = `import { LocalUi } from ${href('src/ui/local.ts')};
import { LOCAL_DEVELOPMENT } from ${href('src/profile.ts')};
const ui = new LocalUi({ invocationCwd: process.cwd(), commandName: 'ch', version: 'test', profile: LOCAL_DEVELOPMENT, env: { TERM: 'xterm', NO_COLOR: '1' }, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
const [rows, next] = JSON.parse(process.argv.at(-1));
const chosen = await ui.nextCandidate(rows, next, new AbortController().signal).catch((error) => error.name);
await ui.line('CHOSEN=' + JSON.stringify(chosen));
await ui.close();
`;

test('#157: after ranking, one question names the next candidate; Start or another ranked candidate', {
  skip: process.platform === 'win32',
}, () => {
  const rows = [
    { rank: 1, targetNo: 12, title: 'Sums of three cubes' },
    { rank: 2, targetNo: 40, title: 'Erdős unit distance' },
    { rank: 3, targetNo: null, title: null },
  ];
  const run = (input: string, candidates: object[] = rows, then?: string) => {
    const parts = [keys(input), ...(then === undefined ? [] : [{ ...keys(then), wait: 'Ranked candidates' }])];
    const transcript = runInPty(nextScript, [JSON.stringify([candidates, 1])], 'Next: CH-12', parts)
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replaceAll('\r', '');
    const chosen = /CHOSEN=(.*)/.exec(transcript);
    assert.ok(chosen, transcript);
    return { transcript, chosen: JSON.parse(chosen[1]!) as unknown };
  };
  // Enter starts the next candidate.
  const started = run('\r');
  assert.match(started.transcript, /Next: CH-12 Sums of three cubes/);
  assert.match(started.transcript, /Show other candidates/);
  assert.equal(started.chosen, 'start');
  // Show other candidates lists the ranked ones with a catalog number, the next first; another is chosen.
  const other = run(`${down}\r`, rows, `${down}\r`);
  assert.match(other.transcript, /CH-12 Sums of three cubes \(next\)/);
  assert.match(other.transcript, /CH-40 Erdős unit distance/);
  assert.equal(other.chosen, 40);
  // Choosing the next one from the list starts it; escape interrupts.
  assert.equal(run(`${down}\r`, rows, '\r').chosen, 'start');
  assert.equal(run('\x1b').chosen, 'AbortError');
  // With no other candidate to choose, only Start is offered.
  const alone = run('\r', rows.slice(0, 1));
  assert.doesNotMatch(alone.transcript, /Show other candidates/);
  assert.equal(alone.chosen, 'start');
});
