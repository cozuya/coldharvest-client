// #41 B06: `target` parsing, proposal wording and the text restored by No. The proposal is untrusted terminal text.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { researchSelectedFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { parseArguments } from '../src/args.ts';
import { proposalLines, decisionLabels } from '../src/ui/target.ts';
import { submittedText } from '../src/workflow/target.ts';
import { proposalDigest } from '@coldharvest/contracts/go-v1';
import { newInvocation } from '../src/persistence/journal.ts';

test('target takes no arguments: the description never comes from argv or shell history', () => {
  assert.deepEqual(parseArguments(['target']), { ok: true, command: { kind: 'target' } });
  const extra = parseArguments(['target', 'my problem']);
  assert.equal(extra.ok, false);
  assert.match((extra as any).message, /takes no arguments; describe the problem in the editor/);
  assert.deepEqual(parseArguments(['target', '--help']), { ok: true, command: { kind: 'help' } });
});

test('a resolved proposal shows the exact statement, identity, history and what Yes does', async () => {
  const fixture = await proposalFixture();
  const lines = proposalLines(fixture, 7).map((line) => line.text);
  assert.match(
    lines[0]!,
    /^Proposed new catalog problem CH-1, recorded from your description \(difficulty not assessed\): /
  );
  assert(lines.includes('Exact statement:'));
  assert(lines.some((line) => line.startsWith('Source: ')));
  assert(lines.includes('Your earlier attempts on this problem: 0.'));
  assert(lines.some((line) => line.startsWith('Yes starts one new attempt on exactly this statement')));
  assert.equal(lines.at(-1), 'You can edit and resubmit your description 7 more times.');
  const existing = proposalLines(
    { ...fixture, binding: { ...fixture.binding!, created: false }, attempts: { own: 2, others: 1 } },
    0
  ).map((line) => line.text);
  assert.match(existing[0]!, /^Proposed existing catalog problem CH-1: /);
  assert(existing.includes('Your earlier attempts on this problem: 2. Other recorded attempts: 1.'));
  assert.equal(existing.at(-1), 'No more edits are allowed for this target; you can confirm or decline.');
  const refused = proposalLines(
    { ...fixture, admission: { state: 'refused', reason: 'catalog_prior_resolved' } },
    1
  ).map((line) => line.text);
  assert(refused.some((line) => /^Yes records an attempt that will not start: the catalog records/.test(line)));
  assert.equal(decisionLabels.confirm, 'Yes — attempt exactly this problem');
});

test('unresolved proposals explain the question and never contain terminal controls', async () => {
  const fixture = await proposalFixture();
  const hostile = '\u001b[2J\u001b]0;owned\u0007SYNTHETIC \u202eTITLE';
  const ambiguous = proposalLines(
    {
      ...fixture,
      outcome: 'ambiguous',
      binding: null,
      target: null,
      admission: null,
      attempts: null,
      note: `Which one? ${hostile}`,
      alternatives: [{ summary: `Reading ${hostile}`, distinction: 'Bounded walks.' }],
      matches: [{ problemId: fixture.binding!.problemId, problemNo: 9, title: hostile }],
    },
    0
  );
  const text = ambiguous.map((line) => line.text).join('\n');
  assert.match(text, /could mean more than one problem/);
  assert.match(text, /Overlapping catalog problem CH-9: /);
  assert.equal(ambiguous.at(-1)!.text, 'No more edits are allowed for this target; you can only decline it.');
  assert.doesNotMatch(text, /[\u001b\u0007\u202e]/);
  const insufficient = proposalLines(
    {
      ...fixture,
      outcome: 'insufficient',
      binding: null,
      target: null,
      admission: null,
      attempts: null,
      note: 'Name the source.',
    },
    3
  ).map((line) => line.text);
  assert.deepEqual(insufficient.slice(1, 3), ['Missing:', 'Name the source.']);
});

test('No restores the latest typed text: the first request, then the newest journaled revision', () => {
  const entry = newInvocation({ kind: 'target' }, '/tmp');
  assert.equal(submittedText(entry), undefined);
  const withStart = { ...entry, startRequest: { text: 'First description.' } } as any;
  assert.equal(submittedText(withStart), 'First description.');
  const revised = {
    ...withStart,
    operations: [{ operation: 'reviseTarget', state: 'acknowledged', body: { text: 'Second description.' } }],
  };
  assert.equal(submittedText(revised), 'Second description.');
  // A later revision refused as stale (or still pending) keeps the participant's typed edits across commands.
  const refused = {
    ...revised,
    operations: [
      ...revised.operations,
      { operation: 'reviseTarget', state: 'rejected', body: { text: 'Third, typed.' } },
    ],
  };
  assert.equal(submittedText(refused), 'Third, typed.');
});

async function proposalFixture() {
  const { operations } = await researchSelectedFixtures();
  // A resolved, newly created proposal built from the fixture's catalog projection and digest-bound like the server's.
  const confirm = operations.confirmTarget.body;
  const history = operations.getProblemHistory.response;
  const unsigned = {
    id: confirm.proposalId,
    sequence: 1,
    outcome: 'resolved' as const,
    binding: {
      problemId: history.problem.problemId,
      versionId: history.problem.versionId,
      problemNo: history.problem.problemNo,
      created: true,
    },
    target: {
      title: history.problem.title,
      discipline: 'combinatorics',
      topics: [],
      aliases: [],
      statement: history.problem.statement,
      assumptions: history.problem.assumptions!,
      resolutionCriteria: history.problem.resolutionCriteria!,
      layExplanation: 'SYNTHETIC lay explanation.',
      authors: [],
      firstPosed: { value: null, precision: 'unknown' },
      sources: history.problem.sources,
      canonicalSourceIds: [],
      questionLocator: history.problem.questionLocator!,
      scope: history.problem.scope!,
      difficulty: null,
      rationale: 'SYNTHETIC rationale.',
    },
    matches: [],
    alternatives: [],
    note: null,
    admission: { state: 'eligible' as const, reason: null },
    attempts: { own: 0, others: 0 },
  };
  return { ...unsigned, sha256: await proposalDigest(unsigned as any) } as any;
}

test('resolver outputs normalize cited source URLs like screen roles before validation', async () => {
  const { parseResearch } = await import('../src/providers/types.ts');
  const { researchFixtures } = await import('@coldharvest/contracts/go-v1/fixtures');
  const shared = await researchFixtures();
  const novelty: any = shared.outputs.find((value) => value.kind === 'novelty');
  const raw = 'HTTPS://EXAMPLE.invalid/conjectures';
  const candidate = {
    ...shared.candidate,
    difficulty: null,
    sources: shared.candidate.sources.map((source) => ({ ...source, url: raw })),
  };
  const result = {
    kind: 'target_resolution',
    outcome: 'resolved',
    candidate,
    catalogChoice: null,
    alternatives: [],
    note: null,
    retrieval: {
      ...novelty.retrieval,
      sources: novelty.retrieval.sources.map((source: any) => ({ ...source, url: raw })),
    },
  };
  const request = { task: { kind: 'target_resolution', problemVersionId: null, critiqueTarget: null } } as any;
  const parsed: any = parseResearch(request, { result, files: [] });
  assert.equal(parsed.result.candidate.sources[0].url, 'https://example.invalid/conjectures');
  assert.equal(parsed.result.retrieval.sources[0].url, 'https://example.invalid/conjectures');
});

test('the confirmed statement is displayed exactly: indentation, repeated spaces and tabs survive', async () => {
  const { LocalUi } = await import('../src/ui/local.ts');
  const { ResearchUi } = await import('../src/ui/research.ts');
  const { LOCAL_DEVELOPMENT } = await import('../src/profile.ts');
  const fixture = await proposalFixture();
  const statement = 'Does this hold?\ndef f(n):\n    if n:\n        return  1\n\treturn 0';
  for (const tty of [false, true]) {
    let output = '';
    const stream = {
      isTTY: tty,
      columns: 60,
      write: (text: string) => {
        output += text;
      },
    };
    const ui = new LocalUi({
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: {},
      stdout: stream,
      stderr: stream,
    } as any);
    await new ResearchUi(ui).proposal({ ...fixture, target: { ...fixture.target, statement } }, 1);
    await ui.close();
    // Strip only Clack's guide prefix; the statement's own whitespace must remain.
    const rows = output.split('\n').map((row) => row.replace(/^\u001b\[[0-9;]*m?│\u001b\[[0-9;]*m?\s{2}|^│\s{2}/u, ''));
    for (const expected of ['def f(n):', '    if n:', '        return  1', '        return 0'])
      assert(
        rows.some((row) => row.endsWith(expected) && row.replace(expected, '').trim() === ''),
        `${tty}: ${expected}\n${output}`
      );
  }
});

test('a tab-heavy confirmed statement renders in linear time with exact tab stops', async () => {
  const { LocalUi } = await import('../src/ui/local.ts');
  const { LOCAL_DEVELOPMENT } = await import('../src/profile.ts');
  let output = '';
  const stream = { write: (text: string) => void (output += text) };
  const ui = new LocalUi({
    invocationCwd: '/tmp',
    commandName: 'ch',
    version: 'test',
    profile: LOCAL_DEVELOPMENT,
    env: {},
    stdout: stream,
    stderr: stream,
  } as any);
  const started = performance.now();
  await ui.exact(`x${'\t'.repeat(19999)}`);
  await ui.exact('ab\tc\t\td漢\te');
  await ui.close();
  assert(performance.now() - started < 2000, 'a 20,000-tab statement never blocks the event loop');
  // The first output line is the LOCAL DEVELOPMENT title.
  const rows = output.split('\n').slice(1);
  assert.equal(rows[0], `x${' '.repeat(7)}${' '.repeat(8 * 19998)}`);
  // Tab stops follow display columns, counting the wide character as two cells.
  assert.equal(rows[1], `ab${' '.repeat(6)}c${' '.repeat(7)}${' '.repeat(8)}d漢${' '.repeat(5)}e`);
});

test('hidden characters in a confirmed proposal are shown as tokens, never stripped', async () => {
  const fixture = await proposalFixture();
  const statement = 'Every graph\u202e reversed\u{E0041}\u200b has property R.';
  const lines = proposalLines({ ...fixture, target: { ...fixture.target, statement, title: 'Title\u2066x' } }, 1).map(
    (line) => line.text
  );
  const text = lines.join('\n');
  assert(text.includes('Every graph[U+202E] reversed[U+E0041][U+200B] has property R.'), text);
  assert(text.includes('Title[U+2066]x'), text);
  assert.doesNotMatch(text, /[\u202e\u2066\u200b]|\u{E0041}/u);
});

test('the resolver may answer a clarification without a lookup; screens still require one', async () => {
  const { requiresRetrieval } = await import('../src/providers/types.ts');
  const of = (kind: string) => ({ task: { kind } }) as any;
  assert.equal(requiresRetrieval(of('target_resolution')), false);
  for (const kind of ['scout', 'quick_screen', 'novelty']) assert.equal(requiresRetrieval(of(kind)), true, kind);
});

test('a confirmed proposal is never truncated, even when hidden characters expand into tokens', async () => {
  const { LocalUi } = await import('../src/ui/local.ts');
  const { ResearchUi } = await import('../src/ui/research.ts');
  const { LOCAL_DEVELOPMENT } = await import('../src/profile.ts');
  const fixture = await proposalFixture();
  const cases = [
    `${'x\r\n'.repeat(6000)}FINAL CONDITION`,
    `${'x'.repeat(19990)}${'\u200b'.repeat(5)}TAIL`,
    `${'\u200b'.repeat(2500)}and only if the qualifying clause holds`,
  ];
  for (const statement of cases) {
    const title = `${'t'.repeat(480)}${'\u200b'.repeat(10)}TITLE-END`;
    const scope = `${'s'.repeat(1990)}${'\u200b'.repeat(5)}SCOPE-END`;
    const lines = proposalLines({ ...fixture, target: { ...fixture.target, statement, title, scope } }, 1);
    // The visible end of each statement (hidden characters before it are shown as tokens).
    const tail = statement.endsWith('TAIL') ? '[U+200B]TAIL' : statement.slice(-15);
    assert(
      lines.some((line) => line.exact && line.text.endsWith(tail)),
      `the statement keeps its end: ${tail}`
    );
    assert(lines[0]!.text.endsWith('TITLE-END'));
    assert(lines.some((line) => line.text.endsWith('SCOPE-END')));
    let output = '';
    const stream = { columns: 80, write: (text: string) => void (output += text) };
    const ui = new LocalUi({
      invocationCwd: '/tmp',
      commandName: 'ch',
      version: 'test',
      profile: LOCAL_DEVELOPMENT,
      env: {},
      stdout: stream,
      stderr: stream,
    } as any);
    await new ResearchUi(ui).proposal({ ...fixture, target: { ...fixture.target, statement, title, scope } }, 1);
    await ui.close();
    assert(output.includes(tail), 'the rendered terminal output keeps the end of the statement');
    assert(output.includes('TITLE-END') && output.includes('SCOPE-END'));
    assert(!output.includes('…'), 'nothing confirmed is elided');
  }
});

test('the resolver loop skips settled resolver tasks and redispatches a definitive rejection', async () => {
  const { researchSelectedFixtures } = await import('@coldharvest/contracts/go-v1/fixtures');
  const { resolveTarget } = await import('../src/workflow/target.ts');
  const { operations } = await researchSelectedFixtures();
  const start = operations.startTarget.response.workflow;
  const resolver = start.tasks[0]!;
  const picked = async (tasks: unknown[]) => {
    const workflow = { ...start, tasks };
    const session = {
      refresh: async () => workflow,
      entry: async () => ({ operations: [] }),
    };
    const execution = {
      transfer: { session },
      execute: async (taskId: string) => {
        throw new Error(`picked:${taskId}`);
      },
    };
    try {
      await resolveTarget(execution as any, { event: async () => {} } as any, new AbortController().signal);
      return 'none';
    } catch (error) {
      return (error as Error).message.startsWith('picked:') ? (error as Error).message.slice(7) : (error as any).code;
    }
  };
  const id = (n: number) => `00000000-0000-4000-8000-0000000001${n.toString().padStart(2, '0')}`;
  // An abandoned earlier resolver is history, never a second open task.
  assert.equal(
    await picked([
      { ...resolver, id: id(1), state: 'abandoned' },
      { ...resolver, id: id(2), state: 'awaiting_input' },
    ]),
    id(2)
  );
  // A definitive rejection before execution is the task to dispatch again.
  assert.equal(await picked([{ ...resolver, id: id(3), state: 'rejected_before_execution' }]), id(3));
  // Two genuinely open resolver tasks are refused rather than guessed.
  assert.equal(
    await picked([
      { ...resolver, id: id(4), state: 'awaiting_input' },
      { ...resolver, id: id(5), state: 'ready' },
    ]),
    'INVALID_TRANSITION'
  );
});

// Issue 46 B02: the editor shows one sliding row, so the exact submitted text is echoed before any request.
test('the submitted-text echo counts lines and bytes, reveals hidden characters and caps only the display', async () => {
  const { submittedLines, submittedDisplayLines, submittedDisplayCharacters } = await import('../src/ui/target.ts');
  const text = 'Prove it:\n\tindented\u200bline\r\n  two  spaces\n';
  const [header, body, ...rest] = submittedLines(text);
  assert.equal(header!.text, `Submitted (3 lines, ${Buffer.byteLength(text)} bytes):`);
  assert.equal(body!.exact, true);
  assert.equal(body!.text, 'Prove it:\n\tindented[U+200B]line[U+000D]\n  two  spaces');
  assert.deepEqual(rest, []);
  assert.equal(submittedLines('x')[0]!.text, 'Submitted (1 line, 1 byte):');
  const long = Array.from({ length: submittedDisplayLines + 3 }, (_, i) => `line ${i}`).join('\n');
  const capped = submittedLines(long);
  assert.equal(capped[1]!.text.split('\n').length, submittedDisplayLines);
  assert.equal(capped.at(-1)!.text, '(3 more lines not shown; the full text was submitted.)');
  assert.equal(submittedLines(long + '\nlast').at(-1)!.text, '(4 more lines not shown; the full text was submitted.)');
  // Terminal pastes commonly use CR line breaks: each still ends a line and stays visible (B02-R1 P3).
  const pasted = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\r');
  const crRows = submittedLines(pasted);
  assert.equal(crRows[0]!.text, `Submitted (100 lines, ${Buffer.byteLength(pasted)} bytes):`);
  assert.equal(crRows[1]!.text.split('\n').length, submittedDisplayLines);
  assert.equal(crRows[1]!.text.split('\n')[0], 'line 0[U+000D]');
  assert.equal(crRows.at(-1)!.text, '(60 more lines not shown; the full text was submitted.)');
  // One very long line is bounded by displayed characters, never splitting a token.
  const wideText = `${'x'.repeat(submittedDisplayCharacters - 3)}\u200b${'y'.repeat(30000)}\nnext`;
  const wide = submittedLines(wideText);
  assert.equal(wide[0]!.text, `Submitted (2 lines, ${Buffer.byteLength(wideText)} bytes):`);
  assert.equal(wide[1]!.text, 'x'.repeat(submittedDisplayCharacters - 3));
  assert.equal(wide.at(-1)!.text, '(The rest of line 1 and 1 more line not shown; the full text was submitted.)');
  assert.equal(submittedLines('a\r\nb\rc\n')[0]!.text, 'Submitted (3 lines, 7 bytes):');
  // Tabs cost their rendered width (8-column stops), so a tab-heavy paste stays within the cap (B02-R2).
  const tabs = submittedLines(`x${'\t'.repeat(3999)}`);
  assert.equal(tabs[1]!.text, `x${'\t'.repeat(submittedDisplayCharacters / 8)}`);
  assert.equal(tabs.at(-1)!.text, '(The rest of line 1 not shown; the full text was submitted.)');
  // A budget used up exactly at a line end hides the next line instead of showing it as blank.
  const exact = submittedLines(`${'a'.repeat(submittedDisplayCharacters)}\nB`);
  assert.equal(exact[1]!.text, 'a'.repeat(submittedDisplayCharacters));
  assert.equal(exact.at(-1)!.text, '(1 more line not shown; the full text was submitted.)');
  // A cut never splits a grapheme: a combining overlay stays with its base (B02-R3 P2).
  const overlay = `${'x'.repeat(submittedDisplayCharacters - 1)}=\u0338`;
  assert.deepEqual(
    submittedLines(overlay).map((line) => line.text),
    [`Submitted (1 line, ${Buffer.byteLength(overlay)} bytes):`, overlay]
  );
  const past = submittedLines(`${'x'.repeat(submittedDisplayCharacters)}=\u0338`);
  assert.equal(past[1]!.text, 'x'.repeat(submittedDisplayCharacters));
  assert.equal(past.at(-1)!.text, '(The rest of line 1 not shown; the full text was submitted.)');
  const wideCut = submittedLines(`${'x'.repeat(submittedDisplayCharacters - 1)}漢`);
  assert.equal(wideCut[1]!.text, 'x'.repeat(submittedDisplayCharacters - 1));
});

test('No → edit → resubmit echoes the revised text before the revision is sent', async () => {
  const { researchSelectedFixtures } = await import('@coldharvest/contracts/go-v1/fixtures');
  const { resolveTarget } = await import('../src/workflow/target.ts');
  const { operations } = await researchSelectedFixtures();
  const start = operations.startTarget.response.workflow;
  const proposal = { ...(await proposalFixture()), outcome: 'resolved' };
  const workflow = {
    ...start,
    status: 'awaiting_confirmation',
    tasks: [{ ...start.tasks[0]!, state: 'returned' }],
    selected: { ...(start as any).selected, proposal, submissions: 1 },
  };
  const order: string[] = [];
  const session = {
    refresh: async () => workflow,
    entry: async () => ({ operations: [], startRequest: { text: 'Original' } }),
    mutate: async (_label: string, operation: string) => {
      order.push(`send:${operation}`);
      throw new Error('stop');
    },
  };
  const view = {
    event: async () => {},
    proposal: async () => {},
    submitted: async (text: string) => {
      order.push(`echo:${text}`);
    },
    targetPrompts: {
      decision: async () => 'revise' as const,
      text: async (initial: string | undefined) => `${initial} revised`,
    },
  };
  await assert.rejects(
    resolveTarget({ transfer: { session } } as any, view as any, new AbortController().signal),
    /stop/
  );
  assert.deepEqual(order, ['echo:Original revised', 'send:reviseTarget']);
});

test('a real PTY shows the exact submitted text after Ctrl+D', { skip: process.platform === 'win32' }, async () => {
  const { pathToFileURL } = await import('node:url');
  const path = await import('node:path');
  const { runInPty, keys, paste } = await import('./helpers/pty.mts');
  const local = pathToFileURL(path.resolve('src/ui/local.ts')).href;
  const research = pathToFileURL(path.resolve('src/ui/research.ts')).href;
  const profile = pathToFileURL(path.resolve('src/profile.ts')).href;
  const script = `import { LocalUi } from ${JSON.stringify(local)};
import { ResearchUi } from ${JSON.stringify(research)};
import { LOCAL_DEVELOPMENT } from ${JSON.stringify(profile)};
const ui = new LocalUi({ invocationCwd: process.cwd(), commandName: 'ch', version: 'test', profile: LOCAL_DEVELOPMENT, env: { TERM: 'xterm', NO_COLOR: '1' }, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
const view = new ResearchUi(ui);
const text = await ui.targetPrompts().text(undefined, new AbortController().signal);
await view.submitted(text);
await ui.line('ECHO_DONE');
await ui.close();
`;
  const typed = 'Show every graph\n\tsatisfies\u200b P.';
  const output = runInPty(script, [], 'Limit: 32 KiB.', [keys(paste(typed)), keys('\x04')])
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replaceAll('\r', '');
  const after = output.slice(output.lastIndexOf('Limit: 32 KiB.'));
  const echo = after.indexOf(`Submitted (2 lines, ${Buffer.byteLength(typed)} bytes):`);
  assert(echo >= 0, after);
  const shown = after.slice(echo);
  assert.match(shown, /Show every graph/);
  // The tab expands to its tab stop inside the display frame; the invisible character is a visible token.
  assert.match(shown, /satisfies\[U\+200B\] P\./);
  assert.match(shown, / {8}satisfies/);
  assert(shown.indexOf('satisfies') < shown.indexOf('ECHO_DONE'));
});
