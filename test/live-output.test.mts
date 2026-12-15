// #92 B1: the shared live region, durable step lines, result cards and the outro, on a terminal at
// 60 and 100 columns and as plain output.
import { test } from 'node:test';
import { S_STEP_ACTIVE, S_STEP_CANCEL, S_STEP_ERROR, S_STEP_SUBMIT } from '@clack/prompts';
import assert from 'node:assert/strict';
import { LocalUi } from '../src/ui/local.ts';
import { StatusBoard } from '../src/ui/status.ts';
import { renderCard } from '../src/ui/card.ts';
import { providerName } from '../src/ui/names.ts';
import { elapsedText, spendMeter } from '../src/ui/stage.ts';
import { LOCAL_DEVELOPMENT, releaseProfile, RELEASE_ORIGIN } from '../src/profile.ts';
import { presentWelcome } from '../src/presenter.ts';
import { sanitizeTerminalText, textCells, wrapExact } from '../src/text.ts';

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const visible = (text: string) => text.replace(ANSI, '').replaceAll('\r', '');
function terminal(columns: number, isTTY = true, rows = 40) {
  const writes: string[] = [];
  return { writes, stream: { columns, rows, isTTY, write: (text: string) => writes.push(text) } };
}
function ui(stream: ReturnType<typeof terminal>['stream'], now: () => number) {
  return new LocalUi(
    {
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: { TERM: 'xterm' },
      stdout: stream,
      stderr: stream,
    },
    now
  );
}
/** The durable lines: everything written outside the live region (whose frames use synchronized output). */
const durable = (writes: readonly string[]) =>
  visible(writes.filter((write) => !write.startsWith('\x1b[?2026h') && !write.startsWith('\r')).join(''));

test('elapsed time reads in seconds, minutes and seconds, then hours and minutes', () => {
  assert.equal(elapsedText(41_900), '41s');
  assert.equal(elapsedText(65_000), '1m 5s');
  assert.equal(elapsedText(3_599_000), '59m 59s');
  assert.equal(elapsedText(8_608_000), '2h 23m');
  assert.equal(elapsedText(-5), '0s');
});

test('exact wrapping keeps words whole, stays exact, and still breaks paths after a slash', () => {
  const text =
    'only the defining Fishburn pattern is bivincular, exactly as spelled out in the statement, that |F_n| = (n+2)(n²−2n+3)/6, for example';
  for (const width of [57, 97]) {
    const lines = wrapExact(text, width);
    assert.equal(lines.join(''), text);
    for (const line of lines) assert(textCells(line) <= width);
    // Every break falls before a space: no line ends inside a word.
    for (const line of lines.slice(1)) assert.match(line, /^ /);
  }
  assert.deepEqual(wrapExact('/home/user/.local/state/coldharvest/verification/abcdef/statement.json', 30), [
    '/home/user/.local/state/',
    'coldharvest/verification/',
    'abcdef/statement.json',
  ]);
  assert.deepEqual(wrapExact('x'.repeat(25), 10), ['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
});

test('a shortened excerpt ends at a word boundary when one is near the cut', () => {
  const text = 'Related enumerations for classes with 321 avoidance, but those are different target classes';
  const short = sanitizeTerminalText(text, { maxLength: 80 });
  assert.equal(short, 'Related enumerations for classes with 321 avoidance, but those are different…');
  assert(short.length <= 80);
  assert.equal(sanitizeTerminalText('x'.repeat(10), { maxLength: 5 }), 'xxxx…');
  assert.equal(sanitizeTerminalText('abcdef ghij', { maxLength: 8 }), 'abcdef…');
});

test('unknown provider keys are shown sanitized, known ones by their display name', () => {
  assert.equal(providerName('openai'), 'OpenAI');
  assert.equal(providerName('anthropic'), 'Anthropic');
  assert.equal(providerName('other\x1b[31m'), 'other[31m');
});

for (const columns of [60, 100])
  test(`a live step shows growing timers and lanes, then collapses to one durable line (${columns} columns)`, async () => {
    let now = 0;
    const t = terminal(columns);
    const view = ui(t.stream, () => now);
    try {
      const step = await view.step('Solving…');
      await step.lane('Anthropic', 'working');
      await step.lane('OpenAI', 'working');
      now = 258_000;
      await step.lane('OpenAI', 'returned', 'success');
      now = 760_000;
      await step.footer('Spent $35.99 of $53.23');
      const region = visible(t.writes.at(-1)!);
      assert.match(region, /^│\n[◒◐◓◑•oO0] {2}Solving… · 12m 40s\n/);
      assert.match(region, /│ {4}Anthropic {2}[◒◐◓◑•oO0] working {3}12m 40s\n/);
      assert.match(region, /│ {4}OpenAI {5}[✓+] returned {2}4m 18s\n/);
      assert.match(region, /│ {2}Spent \$35\.99 of \$53\.23\n$/);
      for (const line of region.split('\n')) assert(textCells(line) < columns);
      // While it runs nothing about the step is durable: the label is not also printed above the region.
      assert.equal(durable(t.writes).includes('Solving'), false);
      now = 1_265_000;
      await step.done('Solved');
      assert.match(durable(t.writes), /│\n◇ {2}Solved · Anthropic 21m 5s · OpenAI 4m 18s\n$/);
      // A second step's line sits directly under the first.
      const next = await view.step('Critiquing…');
      now = 1_300_000;
      await next.done();
      assert.match(durable(t.writes), /◇ {2}Solved · Anthropic 21m 5s · OpenAI 4m 18s\n◇ {2}Critiquing · 35s\n$/);
    } finally {
      await view.close();
    }
    const all = t.writes.join('');
    assert(all.lastIndexOf('\x1b[?25h') > all.lastIndexOf('\x1b[?25l'), 'the cursor is shown again');
  });

test('live lane and footer changes redraw in place while durable output clears and restores the region', async () => {
  const t = terminal(80);
  const view = ui(t.stream, () => 0);
  try {
    const step = await view.step('Solving…');
    t.writes.length = 0;
    await step.lane('OpenAI', 'working');
    await step.footer('Checking the proof');
    assert.equal(t.writes.length, 2);
    for (const frame of t.writes) {
      assert.match(frame, /^\x1b\[\?2026h\r\x1b\[\d+A/u);
      assert.doesNotMatch(frame, /\x1b\[\?25[hl]/u);
    }
    assert.match(visible(t.writes[1]!), /Checking the proof/u);

    t.writes.length = 0;
    await view.line('A durable update');
    assert.match(t.writes[0]!, /\x1b\[\?25h$/u);
    assert.match(t.writes.at(-1)!, /^\x1b\[\?2026h\x1b\[\?25l/u);
    assert.match(durable(t.writes), /A durable update/u);
  } finally {
    await view.close();
  }
});

test('a stage that fails or is interrupted collapses to a stopped line and rethrows', async () => {
  let now = 0;
  const t = terminal(80);
  const view = ui(t.stream, () => now);
  try {
    await assert.rejects(
      view.stage('Checking proof attempt 3 with Lean…', async () => {
        now = 102_000;
        throw new Error('broken');
      }),
      /broken/
    );
    await assert.rejects(
      view.stage('Proof attempt 3…', async () => {
        now = 8_710_000;
        throw Object.assign(new Error('stop'), { name: 'AbortError' });
      }),
      /stop/
    );
    const lines = durable(t.writes);
    assert.match(lines, /■ {2}Checking proof attempt 3 with Lean · stopped after 1m 42s\n/);
    assert.match(lines, /■ {2}Proof attempt 3 · interrupted after 2h 23m\n/);
  } finally {
    await view.close();
  }
});

test('without a terminal a step prints its label, lane ends and done text, with no timers or controls', async () => {
  let now = 0;
  const t = terminal(80, false);
  const view = ui(t.stream, () => now);
  const step = await view.step('Reviewing the evidence…');
  await step.lane('Anthropic', 'working');
  await step.footer('not shown');
  now = 70_000;
  await step.lane('OpenAI', 'done', 'success');
  await step.done('Reviewed');
  const quiet = await view.step('Searching…');
  await quiet.done();
  const value = await view.stage('Checking…', async () => 7);
  await view.close();
  assert.equal(value, 7);
  const output = t.writes.join('');
  assert.equal(
    output,
    'ColdHarvest — LOCAL DEVELOPMENT\nReviewing the evidence…\nReviewing the evidence · Anthropic: working\nReviewing the evidence · OpenAI: done\nReviewed\nSearching…\nChecking…\n'
  );
  assert.equal(ANSI.test(output), false);
});

test('a terminal too narrow for the region prints the label and still ends on a durable line', async () => {
  let now = 0;
  const t = terminal(12);
  const view = ui(t.stream, () => now);
  const step = await view.step('Working…');
  now = 3_000;
  await step.done();
  await view.close();
  const lines = durable(t.writes);
  assert.match(lines, /Working…/);
  assert.match(lines, /◇ {2}Working ·\s*(?:│ {2})?3s/);
});

test('coloured rows are cleared by their visible width, not by the length of their colour sequences', () => {
  const previous = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = '1';
  try {
    let now = 0;
    const t = terminal(60);
    const board = new StatusBoard(t.stream, () => now);
    const id = board.openStep('Solving…');
    board.lane(id, 'Anthropic', 'working');
    board.lane(id, 'OpenAI', 'returned', 'success');
    board.resume();
    const drawn = t.writes.at(-1)!;
    const rows = visible(drawn).split('\n').length - 1;
    board.suspend();
    // The clear moves up exactly over the rows drawn: colour codes did not inflate the count.
    assert.equal(t.writes.at(-1), `\r\x1b[${rows}A\x1b[J\x1b[?25h`);
    board.close();
  } finally {
    if (previous === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = previous;
  }
});

for (const columns of [60, 100])
  test(`a result card draws an aligned box with the outcome's symbol (${columns} columns)`, () => {
    const lines = renderCard(
      {
        tone: 'warning',
        title: 'Check incomplete — no earlier proof found, but the search had gaps',
        rows: [
          { label: 'Closest work', value: 'Enumerations of some pattern-avoiding Fishburn permutations · related' },
          { label: 'Cost', value: '≈ $1.04 API-equivalent (subscription) · 2m 33s' },
          { label: 'Report', value: '~/coldharvest-runs/coldharvest-61-35d9256e/novelty.md' },
          'A row without a label.',
        ],
      },
      columns
    ).map(visible);
    assert.equal(lines[0], '│');
    assert.match(lines[1]!, /^▲ {2}Check incomplete/);
    assert.match(lines[1]!, /─╮$/);
    assert.match(lines.at(-1)!, /^╰─+╯$/);
    const widths = new Set(lines.slice(1).map(textCells));
    assert.equal(widths.size, 1, `every box line has one width: ${[...widths].join(', ')}`);
    assert([...widths][0]! < columns);
    const body = lines.slice(2, -1).join('\n');
    assert.match(body, /│ {2}Closest work {2}Enumerations/);
    assert.match(body, /│ {2}Report {8}~\/coldharvest-runs\//);
    assert.match(body, /A row without a label\./);
    // Wrapped values keep a hanging indent under the value column.
    if (columns === 60) assert.match(body, /│ {16}\S/);
  });

test('card symbols follow the tone, and a narrow card moves values under their labels', () => {
  const symbol = (tone: 'success' | 'info' | 'warning' | 'stop') =>
    visible(renderCard({ tone, title: 'T', rows: [] }, 80)[1]!).slice(0, 1);
  assert.deepEqual((['success', 'info', 'warning', 'stop'] as const).map(symbol), [
    S_STEP_ACTIVE,
    S_STEP_SUBMIT,
    S_STEP_ERROR,
    S_STEP_CANCEL,
  ]);
  const narrow = renderCard({ tone: 'info', title: 'Done', rows: [{ label: 'Results path', value: 'abc def' }] }, 30)
    .slice(2, -1)
    .map(visible);
  assert.deepEqual(
    narrow.map((line) => line.replace(/^│ {2}| +│$/g, '')),
    ['Results path', 'abc def']
  );
});

test('the welcome aligns all four commands for each launcher and stacks them together when narrow', async () => {
  for (const commandName of ['ch', 'coldharvest', 'npx coldharvest'] as const) {
    for (const columns of [40, 60, 80]) {
      const { stream, writes } = terminal(columns);
      await presentWelcome({
        invocationCwd: '/tmp',
        commandName,
        version: 'test',
        profile: releaseProfile(RELEASE_ORIGIN),
        env: { TERM: 'xterm' },
        stdout: stream,
        stderr: stream,
      });
      const lines = visible(writes.join('')).split('\n');
      const commands = lines.filter((line) => line.startsWith('│  ' + commandName + ' '));
      assert.equal(commands.length, 4);
      const descriptions = ['Let ColdHarvest', 'Work on', 'Change', 'See all'];
      const offsets = commands.map((line, i) => line.indexOf(descriptions[i]!));
      assert.equal(new Set(offsets).size, 1, lines.join('\n'));
      if (columns === 40 && commandName !== 'ch') {
        assert.equal(offsets[0], -1);
        for (const description of descriptions) assert.ok(lines.some((line) => line.startsWith('│  ' + description)));
      } else assert.ok(offsets[0]! > 0);
      assert.ok(lines.every((line) => textCells(line) <= columns));
      assert.ok(lines.includes('   ' + commandName + ' go'));
    }
  }
});

test('compact results preserve the title, Unicode and exact paths at common terminal widths', () => {
  const folder = '/home/participant/research/' + '数学-a long path/'.repeat(8) + 'result.md';
  const card = {
    compact: true,
    tone: 'success' as const,
    subject: 'CH-23 · Groups',
    title: 'Solved as stated',
    rows: [
      { label: 'Proof', value: 'The order of 界 is infinite.\x1b[2J', highlight: true },
      { label: 'Outside the Lean statement', value: 'No simplicity claim.' },
      { label: 'Folder', value: folder, exact: true },
    ],
  };
  for (const columns of [40, 60, 80, 120]) {
    const rendered = renderCard(card, columns);
    const lines = rendered.map(visible);
    assert.ok(
      lines.every((line) => textCells(line) < columns),
      lines.join('\n')
    );
    assert.ok(!rendered.join('').includes('\x1b[2J'));
    assert.ok(lines.includes('│  CH-23 · Groups'));
    assert.ok(lines.some((line) => line.startsWith(S_STEP_ACTIVE + '  Solved as stated')));
    assert.ok(lines.some((line) => /Proof +The order of 界/.test(line)));
    assert.ok(lines.includes('│  Outside the Lean statement'));
    assert.equal(
      lines
        .slice(lines.indexOf('│  Folder') + 1)
        .map((line) => line.slice(3))
        .join(''),
      folder
    );
  }
  assert.equal(renderCard(card, null).at(-1), 'Folder: ' + folder);
});

test('an action leaves one copyable command, even when longer than the terminal width', async () => {
  const command = 'npx coldharvest publish draft 12345678-aaaa-bbbb-cccc-123456789012';
  for (const isTTY of [true, false]) {
    const t = terminal(40, isTTY);
    const view = ui(t.stream, () => 0);
    await view.outro({ label: 'Reopen the draft', command });
    await view.close();
    const output = visible(t.writes.join(''));
    assert.equal(output.split(command).length, 2);
    assert.ok(output.includes((isTTY ? '\n   ' : 'Next: ') + command + '\n'));
    if (!isTTY) assert.equal(t.writes.join(''), output);
  }
});

test('overlapping steps pin one target, dropping only the reminder when space runs short', () => {
  for (const rows of [4, 5, 24]) {
    const t = terminal(60, true, rows);
    const board = new StatusBoard(t.stream, () => 0);
    try {
      board.openStep('Solving…', 'CH-60 · Target');
      board.openStep('Critiquing…', 'CH-60 · Target');
      board.resume();
      const frame = visible(t.writes.at(-1)!);
      assert.equal(frame.split('CH-60 · Target').length, rows === 4 ? 1 : 2);
      assert.match(frame, /Solving…[\s\S]+Critiquing…/);
    } finally {
      board.close();
    }
  }
});

test('a transient request hides only its successful live step and preserves plain and failed output', async () => {
  for (const isTTY of [true, false]) {
    const t = terminal(60, isTTY);
    const view = ui(t.stream, () => 0);
    try {
      await view.request('Fetching…', 'Fetched', async () => 1, { transient: true });
      assert.equal(durable(t.writes).includes('Fetched'), !isTTY);
      await assert.rejects(
        view.request(
          'Checking…',
          'Checked',
          async () => {
            throw new Error('offline');
          },
          { transient: true }
        ),
        /offline/
      );
      assert.match(durable(t.writes), /request did not finish/i);
    } finally {
      await view.close();
    }
  }
});

test('without a terminal a card is plain lines and the outro is one line', async () => {
  assert.deepEqual(
    renderCard(
      { tone: 'stop', title: 'Verification interrupted', rows: [{ label: 'Spent', value: '$35.99' }, 'x'] },
      null
    ),
    ['Verification interrupted', 'Spent: $35.99', 'x']
  );
  const t = terminal(80, false);
  const view = ui(t.stream, () => 0);
  await view.card({ tone: 'success', title: 'Standard met', rows: [{ label: 'Cost', value: '$1' }] });
  await view.outro('Next: ch novelty CH-61');
  await view.close();
  assert.equal(t.writes.join(''), 'ColdHarvest — LOCAL DEVELOPMENT\nStandard met\nCost: $1\nNext: ch novelty CH-61\n');
});

test('on a terminal the outro closes the guide and wraps under its own indent', async () => {
  const t = terminal(40);
  const view = ui(t.stream, () => 0);
  await view.line('Before.');
  await view.outro('Next: read the gaps in the report, then ch novelty CH-61 to check again');
  await view.close();
  const output = visible(t.writes.join(''));
  assert.match(output, /│\n└ {2}Next: read the gaps in the report,\n {3}then ch novelty CH-61 to check again\n\n$/);
});

test("the owner's CH-1 run: a two-step outro keeps each step on its own line, each made terminal-safe", async () => {
  const steps = "Next: ch novelty CH-1\nThen: ch run CH-1 starts from this run's findings \u001b[31mred";
  const plain = terminal(80, false);
  const flat = ui(plain.stream, () => 0);
  await flat.outro(steps);
  await flat.close();
  assert.equal(
    plain.writes.join(''),
    "ColdHarvest — LOCAL DEVELOPMENT\nNext: ch novelty CH-1\nThen: ch run CH-1 starts from this run's findings [31mred\n"
  );
  const t = terminal(40);
  const view = ui(t.stream, () => 0);
  await view.outro(steps);
  await view.close();
  assert.match(
    visible(t.writes.join('')),
    /│\n└ {2}Next: ch novelty CH-1\n {3}Then: ch run CH-1 starts from this\n {3}run's findings \[31mred\n\n$/
  );
});

test('a lane that ends after the region stopped fitting still prints its outcome', async () => {
  let now = 0;
  const t = terminal(60, true, 5);
  const view = ui(t.stream, () => now);
  try {
    const step = await view.step('Solving…');
    // The bar and the step row fit in five rows; two lanes and a footer then do not.
    assert.equal(durable(t.writes).includes('Solving'), false);
    await step.lane('Anthropic', 'working');
    await step.lane('OpenAI', 'working');
    await step.footer('Spent $1 of $2');
    now = 4_000;
    await step.lane('OpenAI', 'stopped (usage limit)', 'error');
    assert.match(durable(t.writes), /OpenAI: stopped \(usage limit\)/);
    await step.done('Solved', 'error');
  } finally {
    await view.close();
  }
});

test('a failed or cancelled request names itself in its durable line on a terminal', async () => {
  const t = terminal(80);
  const view = ui(t.stream, () => 0);
  try {
    await assert.rejects(
      view.request('Saving settings…', 'Settings saved.', async () => {
        throw new Error('broken');
      })
    );
    await assert.rejects(
      view.request('Starting…', 'Started.', async () => {
        throw Object.assign(new Error('stop'), { name: 'AbortError' });
      })
    );
  } finally {
    await view.close();
  }
  const lines = durable(t.writes);
  assert.match(lines, /■ {2}Saving settings · request did not finish\n/);
  assert.match(lines, /■ {2}Starting · request cancelled\n/);
});

test('short card values sit beside their labels on a wide terminal', () => {
  const lines = renderCard(
    {
      tone: 'success',
      title: 'Check complete',
      rows: [
        { label: 'Cost', value: '$1.04' },
        { label: 'Time', value: '2m 33s' },
      ],
    },
    120
  ).map(visible);
  assert.deepEqual(
    lines.slice(2, -1).map((line) => line.replace(/^│ {2}| +│$/g, '')),
    ['Cost  $1.04', 'Time  2m 33s']
  );
});

test('lane rows need room for their indent before the region renders', () => {
  for (const [columns, renders] of [
    [15, false],
    [16, true],
  ] as const) {
    const t = terminal(columns);
    const board = new StatusBoard(t.stream, () => 0);
    const id = board.openStep('Solving…');
    assert.equal(board.canRender(), true, 'a step row alone fits from 14 columns');
    board.lane(id, 'Anthropic', 'working');
    assert.equal(board.canRender(), renders, `${columns} columns`);
    board.close();
  }
});

test('exact card values wrap without losing or changing a character and are never shortened', () => {
  const where = '"/home/u/My  Projects/coldharvest-12-35d9256e"';
  const url = `https://example.org/${'a'.repeat(2100)}`;
  for (const columns of [40, 100]) {
    const lines = renderCard(
      {
        tone: 'info',
        title: 'Done',
        rows: [
          { label: 'Results', value: where, exact: true },
          { label: 'Prior resolution', value: url, exact: true },
        ],
      },
      columns
    ).map(visible);
    const values = lines
      .slice(2, -1)
      .map((line) => line.replace(/^│ {2}/, '').replace(/ {2}│$/, ''))
      .map((line) => line.replace(/^(?:Results|Prior resolution) +| {18}/, ''));
    const joined = values.map((line) => line.trimEnd()).join('');
    assert(joined.includes(where.replaceAll(' ', '')) || joined.includes(where), joined.slice(0, 80));
    assert(lines.join('').replaceAll(/[│\s]/g, '').includes(url));
  }
  assert.deepEqual(renderCard({ tone: 'info', title: 'T', rows: [{ label: 'U', value: url, exact: true }] }, null), [
    'T',
    `U: ${url}`,
  ]);
});

test('a lane that ran, ended and runs again starts a new timer', () => {
  let now = 0;
  const t = terminal(80);
  const board = new StatusBoard(t.stream, () => now);
  const id = board.openStep('Solving…');
  board.lane(id, 'OpenAI', 'working');
  now = 1_500_000;
  board.lane(id, 'OpenAI', 'stopped', 'error');
  now = 1_510_000;
  board.lane(id, 'OpenAI', 'working');
  now = 1_520_000;
  board.resume();
  assert.match(visible(t.writes.at(-1)!), /OpenAI {2}[◒◐◓◑•oO0] working {2}10s\n/);
  board.close();
});

test('client-go F: a lane waiting for an answer is untimed, and its timer starts again once answered', () => {
  let now = 0;
  const t = terminal(80);
  const board = new StatusBoard(t.stream, () => now);
  const id = board.openStep('Screening 2 candidates…');
  board.lane(id, '1', 'screening');
  now = 60_000;
  // The participant is asked; 8.5 minutes pass before the answer.
  board.lane(id, '1', 'waiting for your answer', null, false);
  now = 570_000;
  board.excludeTime(id, 510_000);
  board.lane(id, '1', 'screening');
  now = 630_000;
  board.resume();
  // Only the minute since the answer is counted, not the 9m 30s since the screen began; the step leaves the wait out.
  const shown = visible(t.writes.at(-1)!);
  assert.match(shown, /1 {2}[◒◐◓◑•oO0] screening {2}1m 0s\n/);
  assert.match(shown, /Screening 2 candidates… · 2m 0s/);
  board.close();
});

test('the proof spend meter fills by the share of the cap spent and stays within its cells', () => {
  const usd = (microusd: number) => '$' + (microusd / 1_000_000).toFixed(2);
  assert.equal(spendMeter(0, 50_000_000, usd), 'Spent $0.00 of $50.00  ' + '░'.repeat(16));
  assert.equal(spendMeter(25_000_000, 50_000_000, usd), 'Spent $25.00 of $50.00  ' + '█'.repeat(8) + '░'.repeat(8));
  // A raised cap or a measured overrun never draws past the bar.
  assert.equal(spendMeter(60_000_000, 50_000_000, usd), 'Spent $60.00 of $50.00  ' + '█'.repeat(16));
});

test('a stage closes on its outcome: a stop mark for one that did not succeed, nothing for a restored phase', async () => {
  const t = terminal(100);
  let now = 0;
  const view = ui(t.stream, () => now);
  await view.stage(
    'Proof attempt 1…',
    async () => 1,
    () => ({ text: 'Proof attempt 1 · rejected by Lean: sorry', end: 'error' })
  );
  await view.stage(
    'Drafting…',
    async () => 2,
    () => ({ hidden: true })
  );
  now = 5_000;
  await view.stage(
    'Proof attempt 2…',
    async () => 3,
    () => 'Proof attempt 2 returned · OpenAI'
  );
  await view.close();
  const lines = durable(t.writes);
  // Not the success mark: the step's own stop mark.
  assert.match(lines, new RegExp('[' + S_STEP_CANCEL + S_STEP_ERROR + ']  Proof attempt 1 · rejected by Lean: sorry'));
  assert.doesNotMatch(lines, /Drafting/);
  assert.match(lines, new RegExp(S_STEP_SUBMIT + '  Proof attempt 2 returned · OpenAI'));
});

test('without a live region, a hidden step says it was restored instead of leaving its label open', async () => {
  const t = terminal(100, false);
  const view = ui(t.stream, () => 0);
  await view.stage(
    'Drafting the main Lean statement…',
    async () => 1,
    () => ({ hidden: true })
  );
  await view.close();
  assert.match(
    t.writes.join(''),
    /Drafting the main Lean statement…\nDrafting the main Lean statement · restored from the saved run\n/
  );
});

test('a live step that stops fitting the terminal writes its label and working lanes once, then lane lines', async () => {
  const t = terminal(80, true, 8);
  const view = ui(t.stream, () => 0);
  const step = await view.step('Screening candidates…');
  await step.lane('CH-1', 'screening');
  for (let n = 2; n <= 10; n++) await step.lane('CH-' + n, 'waiting', undefined, { timed: false });
  await step.lane('CH-1', 'screened', 'success');
  await step.done('Screened 10 candidates');
  await view.close();
  const lines = durable(t.writes);
  // The work in progress stays visible once the region no longer fits.
  assert.match(lines, /Screening candidates…\n/);
  assert.match(lines, /Screening candidates · CH-1: screening\n/);
  assert.match(lines, /Screening candidates · CH-1: screened\n/);
  assert.doesNotMatch(lines, /CH-2: waiting/);
  assert.equal((lines.match(/Screening candidates…\n/g) ?? []).length, 1);
});
