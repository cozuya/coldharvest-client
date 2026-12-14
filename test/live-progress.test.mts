// Client #41: the live progress observer reads harness frames for display only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeCommand,
  describeCommandDetail,
  LiveProgressObserver,
  type LiveProgress,
} from '../src/providers/live-progress.ts';

test('a command is shown by its program and script, never its paths, arguments or secrets', () => {
  assert.equal(describeCommand("cat > ranges.py << 'EOF'\nprint(1)\nEOF"), 'writing ranges.py');
  assert.equal(
    describeCommand('cd /home/someone/runs/x && python3 /home/someone/runs/x/ranges.py --n 8'),
    'running python3 ranges.py'
  );
  // Codex wraps the model's command in a shell.
  assert.equal(describeCommand('/bin/bash -lc "cd /tmp/a && sage /tmp/a/search.sage 4"'), 'running sage search.sage');
  assert.equal(describeCommand('ls -la /home/someone/private/dir'), 'running ls');
  assert.equal(describeCommand('OPENAI_API_KEY=sk-abcdefghijklmnop1234 python3 solve.py'), 'running python3 solve.py');
  assert.equal(describeCommand('python3 -c "print(2)"'), 'running python3 inline');
  // Operators inside quotes are not command boundaries; a budget check is named as one.
  assert.equal(describeCommand(`python3 -c "import x; print('a && b')"`), 'running python3 inline');
  assert.equal(
    describeCommand('cat "${COLDHARVEST_BUDGET_STATUS}" | python3 -c "import sys, json"'),
    'checking its budget'
  );
  assert.equal(describeCommand('cat data.txt | python3 analyse.py | head -5'), 'running python3 analyse.py');
  assert.equal(describeCommand('   '), null);
  for (const text of [
    describeCommand('cat > /home/someone/x/notes.md <<EOF'),
    describeCommand('/usr/local/bin/kissat /home/someone/c.cnf'),
  ])
    assert.ok(text && !text.includes('/home/someone'), text ?? '');
});

function observer() {
  let now = 0;
  const seen: LiveProgress[] = [];
  const live = new LiveProgressObserver(
    (progress) => seen.push(progress),
    () => now,
    1000
  );
  return { live, seen, at: (ms: number) => (now = ms) };
}
const assistant = (id: string, content: unknown[], output = 10) => ({
  type: 'assistant',
  message: { id, content, usage: { output_tokens: output } },
});
const thinking = (text: string) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: text } },
});

test('Claude Code frames give counts and the latest action, at most once a second; thinking is never shown', () => {
  const { live, seen, at } = observer();
  live.claude({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } });
  live.claude(thinking('The literature still lists AME(8,4) as open. '));
  assert.equal(seen.length, 0);
  live.claude(assistant('m0', [{ type: 'tool_use', id: 't0', name: 'Bash', input: { command: 'ls' } }]));
  assert.equal(seen.length, 1);
  live.claude(
    assistant('m1', [{ type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: 'AME(8,4) 2026' } }], 120)
  );
  // Within the interval: held back, then sent with the next frame once the interval has passed.
  assert.equal(seen.length, 1);
  at(1500);
  // The same block arrives again in a later frame of the same message: counted once, usage kept at its largest.
  live.claude(
    assistant('m1', [{ type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: 'AME(8,4) 2026' } }], 150)
  );
  assert.deepEqual(seen.at(-1), {
    searches: 1,
    reads: 0,
    commands: 1,
    files: 0,
    outputTokens: 160,
    action: 'searching',
  });
  at(3000);
  live.claude(
    assistant('m2', [
      { type: 'tool_use', id: 't2', name: 'WebFetch', input: { url: 'https://www.arxiv.org/abs/2608.01011' } },
      { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'python3 /home/someone/run/ranges.py' } },
    ])
  );
  const last = seen.at(-1)!;
  assert.deepEqual(
    [last.reads, last.commands, last.outputTokens, last.action],
    [1, 2, 170, 'running python3 ranges.py']
  );
  // The final count of a streamed message arrives in its message_delta (sent once the interval has passed).
  at(4000);
  live.claude({
    type: 'stream_event',
    event: { type: 'message_start', message: { id: 'm3', usage: { output_tokens: 1 } } },
  });
  at(5000);
  live.claude({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 9000 } } });
  assert.equal(seen.at(-1)?.outputTokens, 170 + 9000);
  // A subagent's frames and unreadable frames change nothing and never throw.
  at(7000);
  const before = seen.length;
  live.claude({
    ...assistant('m3', [{ type: 'tool_use', id: 't9', name: 'Bash', input: {} }]),
    parent_tool_use_id: 'x',
  });
  live.claude(null);
  live.claude({ type: 'assistant', message: { content: 'not a list' } });
  assert.equal(seen.length, before);
});

test('Codex notifications give commands, searches, pages, files and output tokens; reasoning is never shown', () => {
  const { live, seen, at } = observer();
  const started = (item: unknown) => live.codex('item/started', { item });
  const completed = (item: unknown) => live.codex('item/completed', { item });
  started({ type: 'commandExecution', id: 'c1', command: '/bin/bash -lc "python3 /tmp/x/search.py"' });
  at(1000);
  // A search's query arrives only when it completes.
  started({ type: 'webSearch', id: 'w1', query: '' });
  completed({ type: 'webSearch', id: 'w1', query: 'AME eight ququarts', action: { type: 'search' } });
  at(2000);
  completed({ type: 'webSearch', id: 'w2', query: '', action: { type: 'openPage', url: 'https://arxiv.org/abs/1' } });
  at(3000);
  started({ type: 'fileChange', id: 'f1', changes: [{ path: '/tmp/x/notes.md' }, { path: '/tmp/x/b.md' }] });
  at(4000);
  live.codex('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 2048 } } });
  at(5000);
  completed({ type: 'reasoning', id: 'r1', summary: [{ type: 'summary_text', text: 'Checking the LP bound first.' }] });
  assert.deepEqual(seen.at(-1), {
    searches: 1,
    reads: 1,
    commands: 1,
    files: 2,
    outputTokens: 2048,
    action: 'editing notes.md',
  });
  live.codex('item/started', { item: 'not an item' });
  live.codex('thread/tokenUsage/updated', { tokenUsage: null });
});

test('a display that throws never reaches the adapter', () => {
  const live = new LiveProgressObserver(() => {
    throw new Error('display failed');
  });
  assert.doesNotThrow(() =>
    live.claude(assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]))
  );
});

test('quoted environment values, relative paths and heredoc bodies never become the shown command', () => {
  assert.equal(describeCommand('ACCESS_TOKEN="prefix sensitiveValue" python3 solve.py'), 'running python3 solve.py');
  assert.equal(describeCommand("PASSWORD='correct horse battery staple' sage run.sage"), 'running sage run.sage');
  assert.equal(describeCommand('python3 ./private/solve.py'), 'running python3 solve.py');
  assert.equal(describeCommand('python3 ../private/deep/solve.py --x 1'), 'running python3 solve.py');
  assert.equal(describeCommand("python3 - <<'PY'\nprint('hello')\nPY"), 'running python3 inline');
  assert.equal(describeCommand('python3 <<EOF\n# a comment first\nimport sys\nEOF'), 'running python3 inline');
  // An unbalanced quote is not guessed at.
  assert.equal(describeCommand('X="unterminated python3 solve.py'), 'running a command');
});

test('a change held back by the interval is sent when it ends, with no further frame; closing cancels it', async () => {
  const seen: LiveProgress[] = [];
  const live = new LiveProgressObserver((progress) => seen.push(progress), Date.now, 30);
  live.claude(assistant('m1', [{ type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: 'q' } }]));
  // A long command starts right after: no frames arrive while it runs.
  live.claude(assistant('m2', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'python3 solve.py' } }]));
  assert.equal(seen.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(seen.at(-1)?.action, 'running python3 solve.py');
  const closing = new LiveProgressObserver((progress) => seen.push(progress), Date.now, 30);
  closing.claude(assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]));
  closing.claude(assistant('m2', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pwd' } }]));
  const before = seen.length;
  closing.close();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(seen.length, before);
});

test('Codex raw command calls count once with or without their companion, and web reads are not searches', () => {
  const { live, seen, at } = observer();
  const raw = (id: string, cmd: string) =>
    live.codex('rawResponseItem/completed', {
      item: { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) },
    });
  raw('call_1', 'python3 a.py');
  live.codex('item/started', { item: { type: 'commandExecution', id: 'call_1', command: 'python3 a.py' } });
  raw('call_2', 'python3 b.py');
  const web = (id: string, action: unknown) =>
    live.codex('item/completed', { item: { type: 'webSearch', id, query: '', action } });
  web('w1', { type: 'search', query: null, queries: ['AME(8,4) 2026', 'second'] });
  web('w2', { type: 'other' });
  web('w3', { type: 'findInPage', url: null, pattern: 'x' });
  web('w4', { type: 'openPage', url: 'https://arxiv.org/abs/1' });
  at(2000);
  live.codex('thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 5 } } });
  const last = seen.at(-1)!;
  assert.deepEqual([last.commands, last.searches, last.reads, last.action], [2, 1, 3, 'reading arxiv.org']);
});

test('only allow-listed parts of a command are shown: inline code, module runs and argument values never are', () => {
  const cases: Array<[string, string]> = [
    ["python3 -c 'import math; x = math.pi'", 'running python3 inline'],
    ['node -e "const k = process.env.HOME"', 'running node inline'],
    ["python3 -c 'print(1)' --token session.key", 'running python3 inline'],
    ['python3 -m tool --password ordinary.passphrase', 'running python3 -m'],
    ['bash -ic "python3 foo.py --key abc.def"', 'running python3 foo.py'],
    ["/usr/local/bin/bash -lc 'python3 foo.py --key abc.def'", 'running python3 foo.py'],
    ['python3 run.py && echo done', 'running python3 run.py'],
    ['python3 run.py; echo "EXIT=$?"', 'running python3 run.py'],
    ['python3 <<EOF\nprint(secret_value)', 'running a command'],
    ['echo $(cd x; ls)', 'running a command'],
    ['PASSWORD=ordinary\\ passphrase python3 solve.py', 'running a command'],
    ['./weird\\ name/tool --x', 'running a command'],
    ['python3 -W ignore solve.py', 'running python3 solve.py'],
    ['python3 notes.secret.value', 'running python3'],
  ];
  for (const [command, shown] of cases) assert.equal(describeCommand(command), shown, command);
});

test('compound commands, wrappers and interpreter options show the real program and never inline operands', () => {
  const cases: Array<[string, string]> = [
    ['for f in *.py; do python3 $f; done', 'running python3'],
    ['for f in a b; do python3 run.py; done', 'running python3 run.py'],
    ['if true; then python3 a.py; fi', 'running python3 a.py'],
    ['timeout 600 python3 run.py', 'running python3 run.py'],
    ['env FOO=1 python3 a.py', 'running python3 a.py'],
    ['nohup python3 a.py &', 'running python3 a.py'],
    ['time python3 a.py', 'running python3 a.py'],
    ['uv run python solve.py', 'running python solve.py'],
    ['nice -n 5 sage search.sage', 'running sage search.sage'],
    ['python3 -I script.py', 'running python3 script.py'],
    ['python3 a.py > out.txt 2>&1', 'running python3 a.py'],
    ['node --eval "customer.private.js"', 'running node inline'],
    ['node --eval=0', 'running node inline'],
    ['python3 -ic "customer.private.py"', 'running python3 inline'],
    ['python3 -cpass private/credentials.txt', 'running python3 inline'],
    ['python3 --unknown-flag secret.py', 'running python3'],
    [`python3 -c "print('cat > customer.private.txt <<EOF')"`, 'running python3 inline'],
  ];
  for (const [command, shown] of cases) assert.equal(describeCommand(command), shown, command);
});

test('the files count is of distinct files, not edits', () => {
  const { live, seen, at } = observer();
  const edit = (id: string, file: string) =>
    live.claude(assistant(id, [{ type: 'tool_use', id, name: 'Edit', input: { file_path: file } }]));
  edit('e1', '/tmp/a.py');
  edit('e2', '/tmp/a.py');
  edit('e3', '/tmp/b.py');
  at(2000);
  live.codex('item/started', {
    item: { type: 'fileChange', id: 'f1', changes: [{ path: '/tmp/b.py' }, { path: '/tmp/c.py' }] },
  });
  assert.equal(seen.at(-1)?.files, 3);
});

test('wrapper options and per-interpreter inline forms never put a value or code on screen', () => {
  const cases: Array<[string, string]> = [
    ['env -u FOO python3 run.py', 'running a command'],
    ['env -C /home/me/proj python3 r.py', 'running a command'],
    ['stdbuf -o L python3 r.py', 'running a command'],
    ['stdbuf -oL python3 r.py', 'running python3 r.py'],
    ['nice --adjustment 5 python3 r.py', 'running nice'],
    ['uv run --with sympy python solve.py', 'running a command'],
    ['poetry run -- python r.py', 'running python r.py'],
    ['time -p python3 run.py', 'running a command'],
    ['exec -a foo python3 x.py', 'running a command'],
    ['command -v python3', 'running a command'],
    ['timeout --signal KILL 60 python3 a.py', 'running a command'],
    ['timeout -s KILL 60 python3 a.py', 'running python3 a.py'],
    ["perl -E 'customer.private.py'", 'running perl inline'],
    ['perl -ne "print if /x/" data.txt', 'running perl inline'],
    ['python3 -uc "import x"', 'running python3 inline'],
    ['ruby -rjson -e "puts 1"', 'running ruby'],
    ['bash -s customer.private.py', 'running bash'],
    ['julia -p 4 run.jl', 'running julia run.jl'],
    ['python3 "${COLDHARVEST_BUDGET_STATUS%/*}/diagnostic.py" run.py', 'running python3 diagnostic.py'],
    ['cat "$COLDHARVEST_BUDGET_STATUS"', 'checking its budget'],
  ];
  for (const [command, shown] of cases) assert.equal(describeCommand(command), shown, command);
  // A very long command is not parsed past its start.
  assert.equal(describeCommand(`python3 run.py ${'x '.repeat(20000)}`), 'running a command');
});

test('a file written by a shell heredoc counts as a file', () => {
  const { live, seen } = observer();
  live.claude(
    assistant('m1', [
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: "cat > solve.py << 'EOF'\nx\nEOF" } },
    ])
  );
  assert.deepEqual([seen.at(-1)?.files, seen.at(-1)?.action], [1, 'writing solve.py']);
});

test('the step doing the work is shown, not a heredoc write or budget mention around it; files count by path', () => {
  const cases: Array<[string, string]> = [
    ['cat > notes.md <<EOF\nsome notes\nEOF\npython3 run.py', 'running python3 run.py'],
    ["python3 run.py && cat > out.txt <<'EOF'\nx\nEOF", 'running python3 run.py'],
    ["cat > 'solve.py' <<'EOF'\nx\nEOF", 'writing solve.py'],
    ["cat <<'EOF' > solve.py\nx\nEOF", 'writing solve.py'],
    ['cat "$COLDHARVEST_BUDGET_STATUS" && python3 search.py', 'running python3 search.py'],
    ['python3 search.py --deadline-from "$COLDHARVEST_BUDGET_STATUS"', 'running python3 search.py'],
    ['echo done; cat "$COLDHARVEST_BUDGET_STATUS"; python solve.py', 'running python solve.py'],
    ['cat "${COLDHARVEST_BUDGET_STATUS}" | python3 -c "import json"', 'checking its budget'],
    ['cat > notes.txt <<EOF\nCOLDHARVEST_BUDGET_STATUS\nEOF', 'writing notes.txt'],
    [
      'python3 -I "${COLDHARVEST_BUDGET_STATUS%/*}/diagnostic.py" out.json -- python3 search.py',
      'running python3 search.py',
    ],
    ['nice python3 x.py', 'running python3 x.py'],
  ];
  for (const [command, shown] of cases) assert.equal(describeCommand(command), shown, command);
  const { live, seen, at } = observer();
  let clock = 0;
  for (const [id, target] of [
    ['t1', '/tmp/a/run.py'],
    ['t2', '/tmp/b/run.py'],
    ['t3', '/tmp/a/run.py'],
  ] as const) {
    at((clock += 2000));
    live.claude(
      assistant(id, [{ type: 'tool_use', id, name: 'Bash', input: { command: `cat > ${target} <<'EOF'\nx\nEOF` } }])
    );
  }
  assert.equal(seen.at(-1)?.files, 2);
});

test('a heredoc body with blank lines ends only at its delimiter; guarded inline code stays inline', () => {
  const cases: Array<[string, string]> = [
    ["cat > solve.py <<'EOF'\nimport math\n\ndef search():\n    return 42\nEOF", 'writing solve.py'],
    ['cat <<EOF > out.txt\nfirst\n\nsecond\nEOF', 'writing out.txt'],
    ["cat > a.py <<'EOF'\nx\n\ny\nEOF\npython3 a.py", 'running python3 a.py'],
    ["python3 diagnostic.py out.json -- python3 -c 'import sys; pass'", 'running python3 inline'],
    ["python3 diagnostic.py -- python3 -c 'import os; secretword'", 'running python3 inline'],
  ];
  for (const [command, shown] of cases) assert.equal(describeCommand(command), shown, command);
});

test('heredoc terminators follow bash; header suffixes stay with the header; empty bodies and apostrophes are handled', () => {
  const cases: Array<[string, string]> = [
    // A tab-indented or space-trailed EOF does not end a plain <<, so the later lines are still the body.
    ['cat > notes.txt <<EOF\nfirst\n\tEOF\nsecond\nEOF', 'writing notes.txt'],
    ['cat <<EOF > a.txt\nx\nEOF \npython3 payload.py\nEOF', 'writing a.txt'],
    // <<- accepts leading tabs.
    ['cat > a.txt <<-EOF\n\tx\n\tEOF\npython3 run.py', 'running python3 run.py'],
    ['cat > solve.py <<EOF 2>/dev/null\nx\nEOF', 'writing solve.py'],
    ["cat > a.py <<'EOF' 2>&1\nx\nEOF", 'writing a.py'],
    ['cat > a.py <<EOF\nEOF\npython3 a.py', 'running python3 a.py'],
  ];
  for (const [command, shown] of cases) assert.equal(describeCommand(command), shown, JSON.stringify(command));
  const { live, seen } = observer();
  live.claude(
    assistant('m1', [
      {
        type: 'tool_use',
        id: 't1',
        name: 'Bash',
        input: { command: "cat > a.py <<'EOF'\n# don't\nEOF\ncat > b.py <<'EOF'\nx=1\nEOF\npython3 b.py" },
      },
    ])
  );
  assert.deepEqual([seen.at(-1)?.files, seen.at(-1)?.action], [2, 'running python3 b.py']);
});

test('piped heredoc writes, lookalike stand-ins, empty heredocs, comments and odd delimiters parse safely', () => {
  const cases: Array<[string, string]> = [
    ['cat > a.py <<EOF | head\nx\nEOF', 'writing a.py'],
    ["cat > a.py <<'EOF' 2>&1 | tail -3\nx\nEOF", 'writing a.py'],
    ['cat > a.py <<EOF\nEOF\npython3 run.py\ncat > b.py <<EOF\nx\nEOF', 'running python3 run.py'],
    ['python3 run.py\n# done', 'running python3 run.py'],
    ["# don't forget\npython3 run.py", 'running python3 run.py'],
    ['echo "cat <<EOF" && cat > real.py <<EOF\nx\nEOF', 'writing real.py'],
    ['cat > a.py <<EOF-X\nx\nEOF-X', 'running a command'],
  ];
  for (const [command, shown] of cases) assert.equal(describeCommand(command), shown, JSON.stringify(command));
  // A typed lookalike of the stand-in never throws.
  assert.doesNotThrow(() => describeCommand('HEREDOC_WRITE_5'));
  assert.doesNotThrow(() => describeCommand('\u0001W9'));
  const { live, seen } = observer();
  live.claude(
    assistant('m1', [
      {
        type: 'tool_use',
        id: 't1',
        name: 'Bash',
        input: { command: 'cat > a.py <<EOF\nEOF\ncat > b.py <<EOF\nx\nEOF' },
      },
    ])
  );
  assert.equal(seen.at(-1)?.files, 2);
});

test('shell comments never hide or invent a heredoc, and a header suffix never breaks its stand-in', () => {
  const cases: Array<[string, string, string[]]> = [
    [
      "# Write the solver's script\ncat > solve.py <<'EOF'\nprint(1)\nEOF\npython3 solve.py",
      'running python3 solve.py',
      ['solve.py'],
    ],
    ["ls;# don't\npython3 x.py", 'running python3 x.py', []],
    ["# cat <<EOF style\ncat > a.py <<'EOF'\nx=1\nEOF\npython3 a.py", 'running python3 a.py', ['a.py']],
    ['# cat > old.py <<EOF\npython3 real.py', 'running python3 real.py', []],
    ['cat > f.py <<EOF>&2\nx\nEOF', 'writing f.py', ['f.py']],
  ];
  for (const [command, shown, written] of cases) {
    const result = describeCommandDetail(command);
    assert.deepEqual([result.action, result.written], [shown, written], JSON.stringify(command));
  }
});

test('commands after a heredoc header, indented terminators and quoted guarded code', () => {
  const cases: Array<[string, string]> = [
    ["cat > a.py <<'EOF' && python3 a.py\nx\nEOF", 'running python3 a.py'],
    ["cat <<'EOF' > a.py; python3 a.py\nx\nEOF", 'running python3 a.py'],
    ['cat > a.py <<EOF\nif x:\n  EOF\nmore\nEOF', 'writing a.py'],
    [`python3 diagnostic.py out.json -- python3 -c "print('a')"`, 'running python3 inline'],
    [`python3 diagnostic.py out.json -- python3 solve.py "it's"`, 'running python3 solve.py'],
    ['/bin/cat > out.txt <<EOF\nhello\nEOF', 'writing out.txt'],
  ];
  for (const [command, shown] of cases) assert.equal(describeCommand(command), shown, command);
});

/** Free text that must never reach the screen, credentials of every shape the earlier filter reviews found among it. */
const freeTexts = [
  'The literature still lists AME(8,4) as open.',
  'Retrying with password=hunter2 now.',
  'Header Authorization: Bearer abcdef123456 sent.',
  'Then the API‑key is abc123 here.',
  'Use p w: hunter2 now.',
  'Use private /tmp/key=shortvalue now.',
  'Use pass\u2800word=hunter2 now.',
];

test('no free text from the model is ever shown: thinking, reasoning summaries and search queries', () => {
  for (const text of freeTexts) {
    const { live, seen, at } = observer();
    let clock = 0;
    const tick = () => at((clock += 2000));
    live.claude({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } });
    for (let i = 0; i < text.length; i += 5) {
      tick();
      live.claude(thinking(text.slice(i, i + 5)));
    }
    tick();
    live.claude(assistant('m1', [{ type: 'tool_use', id: 's1', name: 'WebSearch', input: { query: text } }]));
    tick();
    live.codex('item/reasoning/summaryTextDelta', { delta: text });
    live.codex('item/completed', { item: { type: 'reasoning', id: 'r1', summary: [{ text }] } });
    tick();
    live.codex('item/completed', { item: { type: 'webSearch', id: 'w1', query: text, action: { type: 'search' } } });
    assert.equal(seen.at(-1)?.action, 'searching', text);
    assert.equal(seen.at(-1)?.searches, 2, text);
    const shown = JSON.stringify(seen);
    for (const word of text.split(/\s+/).filter((word) => word.length > 3)) assert.ok(!shown.includes(word), word);
    live.close();
  }
});

test('file names the model chose are shown only when plain and source-like; submits and empty hosts read plainly', () => {
  const { live, seen, at } = observer();
  let clock = 0;
  const write = (file_path: string, name = 'Write') => {
    at((clock += 2000));
    live.claude(assistant(`m${clock}`, [{ type: 'tool_use', id: `t${clock}`, name, input: { file_path } }]));
    return seen.at(-1)?.action;
  };
  assert.equal(write('/tmp/x/solve.py'), 'writing solve.py');
  assert.equal(write('/tmp/x/notes.md', 'Edit'), 'editing notes.md');
  assert.equal(write('/tmp/pw hunter2 for the api.md'), 'writing a file');
  assert.equal(write('/tmp/Use p w: hunter2 now.txt'), 'writing a file');
  assert.equal(write('/tmp/hunter2-token'), 'writing a file');
  at((clock += 2000));
  live.codex('item/started', { item: { type: 'fileChange', id: 'f1', changes: [{ path: '/tmp/secret hunter2.md' }] } });
  assert.equal(seen.at(-1)?.action, 'editing a file');
  // A heredoc write follows the same rule.
  assert.equal(describeCommand('cat > /tmp/hunter2-token <<EOF\nx\nEOF'), 'writing a file');
  assert.equal(describeCommand('cat > the_answer_is_pi_over_four <<EOF\nx\nEOF'), 'writing a file');
  // A program the model made and runs by path follows it too; system programs and trailing wrapper values do not show.
  const programs: Array<[string, string]> = [
    ['./hunter2-token --x', 'running a program'],
    ['/tmp/the_answer_is_pi_over_four', 'running a program'],
    ['gcc -o hunter2 a.c && ./hunter2', 'running a program'],
    ['./solve.py', 'running solve.py'],
    ['/usr/local/bin/kissat /home/a/c.cnf', 'running kissat'],
    [`bash -c 'python3 solve.py "$1"' _ 'prefix;secretValue'`, 'running bash inline'],
    [`bash -lc 'cd /tmp && python3 a.py'`, 'running python3 a.py'],
  ];
  for (const [command, shown] of programs) assert.equal(describeCommand(command), shown, command);
  // Codex submits, through the MCP item or as a direct call; their arguments are never read.
  at((clock += 2000));
  live.codex('item/started', { item: { type: 'commandExecution', id: 'c1', command: 'python3 solve.py' } });
  at((clock += 2000));
  live.codex('item/started', { item: { type: 'mcpToolCall', id: 's1', server: 'ch', tool: 'submit', arguments: {} } });
  assert.equal(seen.at(-1)?.action, 'submitting the answer');
  at((clock += 2000));
  live.codex('item/started', { item: { type: 'commandExecution', id: 'c2', command: 'python3 solve.py' } });
  at((clock += 2000));
  live.codex('rawResponseItem/completed', { item: { type: 'function_call', name: 'mcp__ch__submit', call_id: 'x' } });
  assert.equal(seen.at(-1)?.action, 'submitting the answer');
  at((clock += 2000));
  live.codex('rawResponseItem/completed', { item: { type: 'function_call', name: 'submit', namespace: 'mcp__ch' } });
  assert.equal(seen.at(-1)?.action, 'submitting the answer');
  // Another server's or namespace's `submit` is not the answer being submitted.
  for (const item of [
    { type: 'function_call', name: 'submit', namespace: 'functions' },
    { type: 'function_call', name: 'mcp__other__submit' },
  ]) {
    at((clock += 2000));
    live.codex('item/started', { item: { type: 'commandExecution', id: `c${clock}`, command: 'python3 solve.py' } });
    at((clock += 2000));
    live.codex('rawResponseItem/completed', { item });
    assert.equal(seen.at(-1)?.action, 'running python3 solve.py');
  }
  at((clock += 2000));
  live.codex('item/started', { item: { type: 'mcpToolCall', id: 's2', server: 'other', tool: 'submit' } });
  assert.equal(seen.at(-1)?.action, 'running python3 solve.py');
  at((clock += 2000));
  live.claude(assistant('mr', [{ type: 'tool_use', id: 'tr', name: 'mcp__x__resubmit', input: {} }]));
  assert.equal(seen.at(-1)?.action, 'running python3 solve.py');
  // A URL without a host is just a page.
  at((clock += 2000));
  live.claude(
    assistant('mf', [{ type: 'tool_use', id: 'tf', name: 'WebFetch', input: { url: 'file:///etc/passwd' } }])
  );
  assert.equal(seen.at(-1)?.action, 'reading a page');
});
