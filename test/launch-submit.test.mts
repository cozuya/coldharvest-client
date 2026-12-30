// The `submit` tool's own server (#57 R6), driven over stdio exactly as a harness drives an MCP server.
import { repairLatex } from '../src/launch/latex-repair.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import {
  modelOutputGrammar,
  outputContextSchema,
  publicationDocumentPaths,
  submitToolDescription,
} from '@coldharvest/contracts/go-v2';
import {
  acceptedSubmissionFile,
  provisionalSubmissionFile,
  readSubmissions,
  reconcileSubmissions,
  submissionIssues,
  submissionLogFile,
  submitServerCommand,
} from '../src/launch/submit.ts';
import { controlCharacterIssues } from '../src/launch/output.ts';
import { parseLaunchResearch } from '../src/providers/types.ts';
import {
  catalogResolution,
  launchInstructions,
  launchOutput,
  nativeFixture,
  rankedScout,
} from './helpers/launch-native.mts';
import { launchRequest } from '../src/launch/engine.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
/** Starts the server for a prepared request and exchanges the given messages, in order. */
async function exchange(directory: string, messages: Record<string, unknown>[]) {
  const { command, args } = submitServerCommand(directory);
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (bytes) => (stdout += bytes));
  child.stderr.on('data', (bytes) => (stderr += bytes));
  for (const message of messages) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  child.stdin.end();
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  assert.equal(code, 0, stderr);
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: number; result?: any; error?: any });
}
/** As `exchange`, but each reply is awaited before the next message, as a harness keeps the tool open while it works. */
async function exchangeInTurn(directory: string, messages: Record<string, unknown>[]) {
  const { command, args } = submitServerCommand(directory);
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const replies: { id: number; result?: any; error?: any }[] = [];
  for (const message of messages) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const { value } = await lines.next();
    replies.push(JSON.parse(value as string));
  }
  child.stdin.end();
  await new Promise((resolve) => child.once('close', resolve));
  return replies;
}
async function prepared(role: 'novelty' | 'scout' | 'solve_preparation' | 'target_resolution' = 'novelty') {
  const f = await nativeFixture(roots, 'anthropic', role);
  const directory = path.join(f.root, 'execution');
  await fs.mkdir(directory, { mode: 0o700 });
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request: f.request }));
  return { directory, request: f.request };
}
const call = (id: number, value: unknown) => ({
  id,
  method: 'tools/call',
  params: { name: 'submit', arguments: value },
});
const novelty = (): Record<string, any> => ({ ...launchOutput('novelty'), targetVersionId: fixtureId(2) });

async function publicationTask(
  provider: 'openai' | 'anthropic',
  context: object,
  outputRole: 'publish' | 'verify_review' = 'publish'
) {
  const f = await nativeFixture(roots, provider, 'solve_preparation');
  const directory = path.join(f.root, 'execution');
  await fs.mkdir(directory, { mode: 0o700 });
  const request = await launchRequest(
    f.task,
    launchInstructions(f.profile, context),
    f.request.executionId,
    { selectedFieldKeys: [] },
    { outputRole }
  );
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  return directory;
}

function publicationOutput(changed: Record<string, string> = {}) {
  return {
    kind: 'publish',
    slug: 'synthetic-proof',
    documents: {
      ...Object.fromEntries(publicationDocumentPaths.map((file) => [file, 'Publication route check.'])),
      NOTICE: null,
      ...changed,
    },
  };
}

test('the publication route check still accepts its synthetic placeholders', async () => {
  const directory = await publicationTask('openai', { routeCheck: true, documents: publicationDocumentPaths });
  const [reply] = await exchangeInTurn(directory, [call(1, publicationOutput())]);
  assert.equal(reply!.result.content[0].text, 'accepted');
});

for (const provider of ['openai', 'anthropic'] as const) {
  test('publish repairs the draft in one submit session and saves only the accepted bytes on ' + provider, async () => {
    const author = 'Test Author';
    const copyright = 'Copyright 2026 Test Author.';
    const directory = await publicationTask(provider, { author, copyright });
    const citation = JSON.stringify({
      'cff-version': '1.2.0',
      title: 'Test result',
      message: 'Cite this work.',
      authors: [{ 'given-names': 'Test', 'family-names': 'Author' }],
    });
    const formula = '$$\nx=x,\\qquad \\frac{1}{2}\\theta\n$$';
    const overview = '1. Start with equality.\n2. Substitute.';
    const readme = [
      '# Topic: Equality',
      '**The equality holds.** The key is reflexivity.',
      '## The question and what is proved',
      formula,
      '## Proof overview',
      overview,
      '## Encoding notes',
      'The type is fixed.',
      '## Provenance',
      'See [source](https://example.org/).',
      copyright,
    ].join('\n\n');
    const documents = { 'README.md': readme, 'CITATION.cff': citation };
    const tests: [string, string, string, RegExp][] = [
      ['publish_display_math', 'README.md', readme.replace(formula, '\\[x=x\\]'), /\$\$/],
      ['publish_display_fence', 'README.md', readme.replace('theta\n$$', 'theta\n'), /line/],
      ['publish_display_fence', 'PROOF.md', 'An equality.\n\n$$\nx=x\n', /PROOF\.md.*publish_display_fence/],
      ['publish_markdown', 'README.md', '> '.repeat(3000) + 'SYNTHETIC-PRIVATE-WRONG', /Simplify deeply nested/],
      [
        'publish_url',
        'README.md',
        readme.replace('[source](https://example.org/)', '`https://example.org/`'),
        /Markdown link/,
      ],
      ['publish_numbered_overview', 'README.md', readme.replace(overview, 'A single step.'), /numbered list/],
      ['publish_copyright', 'README.md', readme.replace(copyright, 'SYNTHETIC-PRIVATE-WRONG'), /copyright/],
      ['publish_copyright_position', 'README.md', readme + '\n\nText after the credit.', /end with/],
      [
        'publish_citation_author',
        'CITATION.cff',
        citation.replace('Test"', 'SYNTHETIC-PRIVATE-WRONG"'),
        /first author/,
      ],
      ['publish_citation_format', 'CITATION.cff', '{bad', /CFF 1.2.0/],
      ['publish_latex_escape', 'README.md', readme.replace('\\qquad', 'qquad'), /qquad.*\\\\qquad/],
      ['publish_latex_escape', 'PROOF.md', '$x=y,\frac{1}{2}$', /U\+000C.*\\\\frac/],
      ['publish_latex_escape', 'PRIOR_ART.md', '$\theta$', /U\+0009.*\\\\theta/],
      // 0.1.14 (CH-55532's PROOF.md): GitHub shows `\(…\)` and `\[…\]` as raw text.
      [
        'publish_math_delimiter',
        'PROOF.md',
        'Let \\(n,m\\ge3\\) and \\(x_{SYNTHETIC-PRIVATE-WRONG}\\).',
        /PROOF\.md has 2 formulas between \\\( \\\), which GitHub shows as raw text\. Write inline math as \$…\$.*\$\$/u,
      ],
      [
        'publish_math_delimiter',
        'PRIOR_ART.md',
        'A display:\n\n\\[\nx^2\n\\]\n',
        /PRIOR_ART\.md has a formula between \\\[ \\\]/u,
      ],
    ];
    const valid = publicationOutput(documents);
    const messages = tests.map(([, key, text], i) => call(i + 1, publicationOutput({ ...documents, [key]: text })));
    const replies = await exchangeInTurn(directory, [...messages, call(tests.length + 1, valid)]);
    const log = await fs.readFile(path.join(directory, submissionLogFile), 'utf8');
    assert.doesNotMatch(log, /SYNTHETIC|qquad|theta|Test Author/);
    const lines = log
      .trim()
      .split('\n')
      .map((entry) => JSON.parse(entry));
    for (const [index, [rule, file, , explanation]] of tests.entries()) {
      const { result } = replies[index]!;
      assert.equal(result.isError, true, rule);
      assert.match(result.content[0].text, explanation, rule);
      assert.doesNotMatch(result.content[0].text, /SYNTHETIC-PRIVATE-WRONG/);
      assert.equal(lines[index].output, false);
      assert.equal(lines[index].provisional, undefined);
      assert.deepEqual(lines[index].issues, [
        { path: rule === 'publish_markdown' ? 'documents' : 'documents.' + file, rule },
      ]);
    }
    assert.equal(replies.at(-1)!.result.content[0].text, 'accepted');
    assert.deepEqual(await readSubmissions(directory), {
      calls: tests.length + 1,
      accepted: 1,
      rejected: tests.length,
      output: valid,
    });
    assert.equal(await fs.readFile(path.join(directory, acceptedSubmissionFile), 'utf8'), JSON.stringify(valid));
    await assert.rejects(fs.stat(path.join(directory, provisionalSubmissionFile)), { code: 'ENOENT' });
  });
}

test('the server offers one tool whose input is the role grammar, and nothing else', async () => {
  const { directory, request } = await prepared();
  const replies = await exchange(directory, [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'ping' },
    { id: 4, method: 'resources/list' },
    { id: 5, method: 'tools/call', params: { name: 'other', arguments: {} } },
  ]);
  assert.deepEqual(
    replies.map((reply) => reply.id),
    [1, 2, 3, 4, 5]
  );
  assert.deepEqual(replies[0]!.result.capabilities, { tools: {} });
  assert.deepEqual(replies[1]!.result.tools, [
    { name: 'submit', description: submitToolDescription, inputSchema: request.task.launch.grammar },
  ]);
  assert.equal(replies[3]!.error.code, -32601);
  assert.equal(replies[4]!.error.code, -32602);
  // Nothing was submitted, so nothing was written.
  assert.deepEqual(await readSubmissions(directory), { calls: 0, accepted: 0, rejected: 0 });
  await assert.rejects(fs.access(path.join(directory, submissionLogFile)), { code: 'ENOENT' });
});

// #179 W8n (live, 2026-12-17, Codex 0.177.4, gpt-6-luna): code mode declared the resolver's candidate as
// `unknown | unknown | unknown | null`, and three resolutions ended `insufficient` after repeated invalid_type refusals.
// Codex keeps a tool's description whole, so there the description states the argument's whole shape.
test('#179 W8n: on Codex the submit tool states the whole argument shape; elsewhere, and for a publication, it does not', async () => {
  const list = async (directory: string) =>
    (
      await exchange(directory, [
        { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { id: 2, method: 'tools/list' },
      ])
    )[1]!.result.tools[0] as { name: string; description: string; inputSchema: unknown };
  // Codex runs every OpenAI route: a subscription's and an API key's.
  for (const mode of ['subscription', 'api_key'] as const) {
    const codex = await nativeFixture(roots, 'openai', 'target_resolution', (profile) => {
      profile.model.mode = mode;
    });
    assert.equal(codex.request.task.model.mode, mode);
    const directory = path.join(codex.root, 'execution');
    await fs.mkdir(directory, { mode: 0o700 });
    await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request: codex.request }));
    // An API-key execution's server checks submissions against its credential's fingerprint.
    if (mode === 'api_key') {
      const { writeCredentialFingerprint } = await import('../src/providers/credential-fingerprint.ts');
      await fs.mkdir(path.join(directory, '.native-session'), { mode: 0o700 });
      await writeCredentialFingerprint(directory, 'SYNTHETIC-only-fixture-key');
    }
    const tool = await list(directory);
    assert.deepEqual(tool.inputSchema, codex.request.task.launch.grammar);
    assert(
      tool.description.startsWith(`${submitToolDescription}\n\nThe argument in full`),
      `${mode}: ${tool.description.slice(0, 300)}`
    );
    for (const part of [
      'kind: "target_resolution"',
      'outcome: "resolved" | "ambiguous" | "insufficient"',
      'asOf: { precision: "day" | "month" | "year" | "unknown"; value: string | null }',
      'workType: "open_problem"',
    ])
      assert(tool.description.includes(part), `${mode}: ${part}`);
  }
  // Claude reads the grammar itself; a publication's draft and README review keep the description their settlement
  // records.
  assert.equal((await list((await prepared('target_resolution')).directory)).description, submitToolDescription);
  const publication = await publicationTask('openai', { routeCheck: true, documents: publicationDocumentPaths });
  assert.equal((await list(publication)).description, submitToolDescription);
  const review = await publicationTask('openai', { routeCheck: true }, 'verify_review');
  assert.equal((await list(review)).description, submitToolDescription);
});

test('a rejection names paths and rules only; the first accepted value is the output; later calls are counted', async () => {
  const { directory } = await prepared();
  const invalid = { ...novelty(), verdict: 'SYNTHETIC-PRIVATE-TEXT' };
  const foreign = { ...novelty(), targetVersionId: fixtureId(9) };
  const second = { ...novelty(), explanation: 'A later, different submission.' };
  const replies = await exchange(directory, [
    { id: 1, method: 'initialize', params: {} },
    call(2, invalid),
    call(3, foreign),
    call(4, novelty()),
    call(5, second),
    call(6, 'not an object'),
  ]);
  const text = (index: number) => replies[index]!.result.content[0].text as string;
  // The schema failure, as path and rule with the rule in plain words; the submitted text is never echoed.
  assert.equal(replies[1]!.result.isError, true);
  assert.match(text(1), /^rejected\nverdict: [a-z_]+ — [^\n]+$/);
  assert(!text(1).includes('SYNTHETIC-PRIVATE-TEXT'));
  // A value that binds another task's target is rejected by the same rule delivery applies.
  assert.match(text(2), /^rejected\n.*input_references/);
  assert.deepEqual([text(3), replies[3]!.result.isError], ['accepted', undefined]);
  assert.equal(text(4), 'accepted');
  assert.equal(replies[5]!.result.isError, true);
  const submissions = await readSubmissions(directory);
  assert.deepEqual([submissions.calls, submissions.accepted, submissions.rejected], [5, 2, 3]);
  // The output is the first accepted value, not the later one.
  assert.deepEqual(submissions.output, novelty());
  // The log holds decisions and sizes only.
  const log = await fs.readFile(path.join(directory, submissionLogFile), 'utf8');
  assert(!log.includes('SYNTHETIC-PRIVATE-TEXT') && !log.includes('A later, different submission.'));
  assert.deepEqual(
    log
      .trim()
      .split('\n')
      .map((line) => {
        const row = JSON.parse(line);
        return [row.call, row.accepted, row.output, row.issues.length > 0];
      }),
    [
      [1, false, false, true],
      [2, false, false, true],
      [3, true, true, false],
      [4, true, false, false],
      [5, false, false, true],
    ]
  );
  assert.equal((await fs.stat(path.join(directory, acceptedSubmissionFile))).mode & 0o777, 0o600);
});

test('an accepted value that no longer matches its log line is not used', async () => {
  const { directory } = await prepared();
  await exchange(directory, [call(1, novelty())]);
  await fs.writeFile(
    path.join(directory, acceptedSubmissionFile),
    JSON.stringify({ ...novelty(), explanation: 'replaced' })
  );
  const submissions = await readSubmissions(directory);
  assert.deepEqual([submissions.calls, submissions.accepted, 'output' in submissions], [1, 1, false]);
});

test('submit names what delivery would only skip: a scout candidate outside the selected fields', async () => {
  const { directory } = await prepared('scout');
  const scout = rankedScout(2);
  scout.outcome.candidates[1].fields = [{ key: 'another-field', originalLabel: 'Another' }];
  const replies = await exchange(directory, [call(1, scout), call(2, rankedScout(1))]);
  assert.match(
    replies[0]!.result.content[0].text,
    /^rejected\noutcome\.candidates\.1\.fields: selected_fields — a candidate may use only the fields selected for this task\.$/
  );
  assert.equal(replies[1]!.result.content[0].text, 'accepted');
});

test('a log line cut short loses nothing: earlier lines stand, and a restarted server appends after a repaired log', async () => {
  const { directory } = await prepared();
  const log = path.join(directory, submissionLogFile);
  await exchange(directory, [call(1, { ...novelty(), verdict: 'not_a_verdict' })]);
  // The server was stopped inside its next append: the last line is a fragment with no line end.
  await fs.appendFile(log, '{"call":2,"accepted":tr');
  assert.deepEqual(await readSubmissions(directory), { calls: 1, accepted: 0, rejected: 1 });
  // The harness starts the server again, and the first acceptance of the execution happens now.
  const replies = await exchange(directory, [call(1, novelty()), call(2, { ...novelty(), explanation: 'Later.' })]);
  assert.deepEqual(
    replies.map((reply) => reply.result.content[0].text),
    ['accepted', 'accepted']
  );
  const submissions = await readSubmissions(directory);
  assert.deepEqual([submissions.calls, submissions.accepted, submissions.rejected], [3, 2, 1]);
  assert.deepEqual(submissions.output, novelty());
  // Every line of the log is complete again.
  for (const line of (await fs.readFile(log, 'utf8')).trim().split('\n')) JSON.parse(line);
});

test('an accepted value whose log line never arrived is still the output, and is never replaced', async () => {
  const { directory } = await prepared();
  const log = path.join(directory, submissionLogFile);
  await exchange(directory, [call(1, { ...novelty(), verdict: 'not_a_verdict' }), call(2, novelty())]);
  // The server was stopped after it wrote the accepted value and before it wrote that call's line.
  const lines = (await fs.readFile(log, 'utf8')).split('\n');
  await fs.writeFile(log, `${lines[0]}\n`);
  const orphaned = await readSubmissions(directory);
  assert.deepEqual([orphaned.calls, orphaned.accepted, orphaned.rejected], [2, 1, 1]);
  assert.deepEqual(orphaned.output, novelty());
  // A restarted server restores the line and keeps that value as the output.
  const replies = await exchange(directory, [call(1, { ...novelty(), explanation: 'After the restart.' })]);
  assert.equal(replies[0]!.result.content[0].text, 'accepted');
  const after = await readSubmissions(directory);
  assert.deepEqual([after.calls, after.accepted, after.rejected], [3, 2, 1]);
  assert.deepEqual(after.output, novelty());
  assert.deepEqual(
    (await fs.readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => [JSON.parse(line).call, JSON.parse(line).output]),
    [
      [1, false],
      [2, true],
      [3, false],
    ]
  );
  // Nothing is left half-written beside the two files.
  assert.deepEqual(
    (await fs.readdir(directory)).filter((name) => name.endsWith('.tmp')),
    []
  );
});

test('the verdict is the reading delivery itself applies: what delivery normalizes is accepted', async () => {
  const { directory, request } = await prepared();
  // A source URL without its trailing slash: delivery rewrites it (R1a), so the tool does not refuse it.
  const bare = novelty();
  bare.retrieval.sources[0].url = 'https://example.com';
  const replies = await exchange(directory, [call(1, bare)]);
  assert.equal(replies[0]!.result.content[0].text, 'accepted');
  const submissions = await readSubmissions(directory);
  // The value is kept as submitted; delivery reads it the same way, and records what it normalized.
  assert.deepEqual(submissions.output, bare);
  const read = parseLaunchResearch(request.task.launch, submissions.output);
  assert.equal((read.output.retrieval as any).sources[0].url, 'https://example.com/');
  assert.equal(read.applied.length, 1);
});

test('the tool never accepts what delivery would refuse: a value that cannot be transported is rejected', async () => {
  const { directory, request } = await prepared('solve_preparation');
  const prompt = (preparedPrompt: string) => ({
    kind: 'solve_preparation',
    targetVersionId: fixtureId(2),
    preparedPrompt,
  });
  // A lone surrogate passes the schema and cannot be sent: delivery refuses it, so the tool does, correctably.
  const replies = await exchange(directory, [
    call(1, prompt('Synthetic \ud800 prompt.')),
    call(2, prompt('Synthetic prompt.')),
  ]);
  assert.equal(
    replies[0]!.result.content[0].text,
    'rejected\n(root): field_shape — the value does not have the shape the schema asks for at this path.'
  );
  assert.equal(replies[1]!.result.content[0].text, 'accepted');
  const submissions = await readSubmissions(directory);
  assert.deepEqual([submissions.calls, submissions.accepted, submissions.rejected], [2, 1, 1]);
  assert.doesNotThrow(() => parseLaunchResearch(request.task.launch, submissions.output));
});

test('submit refuses a re-screen that does not keep a lead of the screen it continues', () => {
  // The service refuses it on delivery (first live gate, server #50 B06L); the tool says so first, by rule.
  const context = outputContextSchema.parse({
    targetVersionId: fixtureId(2),
    resultRevisionId: null,
    snapshotId: null,
    findingIds: [],
    artifactIds: [],
    offeredTargetIds: [],
    selectedFieldKeys: [],
    producedPaths: [],
  });
  const output = { ...launchOutput('novelty'), targetVersionId: fixtureId(2) };
  const priorLeads = [{ id: 'lead-1', url: 'https://example.com/synthetic', role: 'original' }];
  assert.deepEqual(submissionIssues({ outputRole: 'novelty', context, priorLeads }, output), [
    { path: 'retrieval.materialLeads', rule: 'rescreen_prior_leads_kept' },
  ]);
  // A first screen has none to keep: the same output is accepted.
  assert.deepEqual(submissionIssues({ outputRole: 'novelty', context }, output), []);
});

test('the actual submit server rejects a changed catalog standard/date then accepts the corrected value', async () => {
  const { directory, request } = await prepared('target_resolution');
  const { card, output } = catalogResolution();
  request.task.launch.catalogTargets = [card];
  request.task.launch.context.offeredTargetIds = [card.targetId];
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  const bad = structuredClone(output);
  bad.candidate.successStandard = 'SYNTHETIC-PRIVATE-WRONG';
  bad.candidate.documentedStatus.asOf.value = '2025';
  const replies = await exchange(directory, [call(1, bad), call(2, output)]);
  assert.equal(replies[0]!.result.isError, true);
  assert.match(replies[0]!.result.content[0].text, /candidate.successStandard: input_references/);
  assert.match(replies[0]!.result.content[0].text, /candidate.documentedStatus: input_references/);
  assert(!JSON.stringify(replies[0]).includes('SYNTHETIC-PRIVATE-WRONG'));
  assert.notEqual(replies[1]!.result.isError, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, acceptedSubmissionFile), 'utf8')), output);
  const counts = await readSubmissions(directory);
  assert.deepEqual([counts.calls, counts.accepted, counts.rejected], [2, 1, 1]);
  assert.deepEqual(parseLaunchResearch(request.task.launch, output).output, output);
});

test('submit refuses a blocked_everywhere lead the service would refuse, and a go-v2.1 receipt still reads (#67 H05)', async () => {
  const { checkLaunchReceipt } = await import('../src/providers/types.ts');
  const { withoutRevisionDefaults } = await import('@coldharvest/contracts/go-v2');
  const context = outputContextSchema.parse({
    targetVersionId: fixtureId(2),
    resultRevisionId: null,
    snapshotId: null,
    findingIds: [],
    artifactIds: [],
    offeredTargetIds: [],
    selectedFieldKeys: [],
    producedPaths: [],
  });
  const base: any = { ...launchOutput('novelty'), targetVersionId: fixtureId(2) };
  const walled = 'https://example.org/synthetic-walled';
  const output = {
    ...base,
    retrieval: {
      ...base.retrieval,
      materialLeads: [
        {
          id: 'walled',
          source: { url: walled, title: null, locator: null, role: 'prior_art', sourceId: null },
          access: 'unavailable',
          disposition: 'blocked_everywhere',
          comparison: null,
        },
      ],
    },
  };
  const listed = 'blocked_everywhere_listed';
  const issues = (exclusions?: { blockedForEveryone: string[]; blockedForOthers: string[]; aloneInRole: boolean }) =>
    submissionIssues({ outputRole: 'novelty', context, ...(exclusions ? { exclusions } : {}) }, output);
  // Given no source access rule, or a source no other provider is blocked from: refused, while it can be fixed.
  assert.deepEqual(issues(), [{ path: 'retrieval.materialLeads', rule: listed }]);
  assert.deepEqual(issues({ blockedForEveryone: [], blockedForOthers: [], aloneInRole: false }), [
    { path: 'retrieval.materialLeads', rule: listed },
  ]);
  // Every other provider blocked (a refusal in this task completes it), or this provider alone in the role: accepted.
  assert.deepEqual(issues({ blockedForEveryone: [], blockedForOthers: [`url:${walled}`], aloneInRole: false }), []);
  assert.deepEqual(issues({ blockedForEveryone: [], blockedForOthers: [], aloneInRole: true }), []);
  // A receipt kept by the go-v2.1 client (no sourceId) is read as the same output.
  const legacy = withoutRevisionDefaults(base) as Record<string, unknown>;
  assert.doesNotMatch(JSON.stringify(legacy), /sourceId/u);
  assert.doesNotThrow(() =>
    checkLaunchReceipt({ outputRole: 'novelty', context } as never, {
      launch: 'launch-output-v1',
      role: 'novelty',
      output: legacy,
      applied: [],
    })
  );
});

test('the status tool acknowledges only its public field and leaves submit accounting untouched', async () => {
  const { directory, request } = await prepared();
  const status = (id: number, args: unknown) => ({
    id,
    method: 'tools/call',
    params: { name: 'status', arguments: args },
  });
  assert.equal((await exchange(directory, [status(1, { line: 'Working' })]))[0]!.error?.code, -32602);
  request.task.launch.context.declaredStatus = true;
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  const [listed, ok, mixed] = await exchange(directory, [
    { id: 1, method: 'tools/list' },
    status(2, { line: 'Checking the lemma' }),
    status(3, { line: 'Checking', private: 'SYNTHETIC-PRIVATE' }),
  ]);
  assert.equal(listed!.result.tools[0].name, 'submit');
  assert.deepEqual(listed!.result.tools[0].inputSchema, request.task.launch.grammar);
  assert.equal(listed!.result.tools[1].name, 'status');
  assert.deepEqual(ok!.result.content, [{ type: 'text', text: 'Checking the lemma' }]);
  assert.equal(mixed!.result.isError, true);
  assert.doesNotMatch(JSON.stringify(mixed), /SYNTHETIC-PRIVATE/);
  assert.deepEqual(await readSubmissions(directory), { calls: 0, accepted: 0, rejected: 0 });
  assert.deepEqual((await fs.readdir(directory)).sort(), ['prepared.json']);
  await exchange(directory, [call(4, novelty())]);
  assert.deepEqual((await readSubmissions(directory)).output, novelty());
});

test('an unused statement check context is recoverable and an expired dispatch cannot build', async () => {
  const { executionMayHaveStarted } = await import('../src/providers/storage.ts');
  const { checkStatement } = await import('../src/launch/statement-check.ts');
  const { directory } = await prepared('solve_preparation');
  await fs.writeFile(
    path.join(directory, 'statement-check-context.json'),
    JSON.stringify({ deadlineMs: 10000, sources: [] }),
    { mode: 0o600 }
  );
  assert.equal(await executionMayHaveStarted(directory), false);
  await fs.writeFile(path.join(directory, 'dispatch.json'), JSON.stringify({ startedAt: new Date().toISOString() }));
  const draft = {
    kind: 'verify_statement',
    declaration: 'ok',
    relativePath: 'Main.lean',
    source: 'theorem ok : True := by sorry',
  };
  const replies = await Promise.all(
    Array.from({ length: 7 }, () => checkStatement(directory, draft, new AbortController().signal))
  );
  assert.equal(replies.filter(([item]) => item?.message.includes('Too little time')).length, 4);
  assert.equal(replies.filter(([item]) => item?.message.includes('four statement checks')).length, 3);
});

test('overlapping statement tools share the same build lock', async () => {
  const { acquirePathLock } = await import('../src/persistence/path-lock.ts');
  const { checkStatement } = await import('../src/launch/statement-check.ts');
  const { directory } = await prepared('solve_preparation');
  await fs.writeFile(
    path.join(directory, 'statement-check-context.json'),
    JSON.stringify({ deadlineMs: 180_000, sources: [] }),
    { mode: 0o600 }
  );
  await fs.writeFile(path.join(directory, 'dispatch.json'), JSON.stringify({ startedAt: new Date().toISOString() }));
  const release = await acquirePathLock(
    path.join(directory, 'statement-check-lock'),
    path.join(directory, 'statement-check-build')
  );
  try {
    const [message] = await checkStatement(
      directory,
      {
        kind: 'verify_statement',
        declaration: 'ok',
        relativePath: 'Main.lean',
        source: 'theorem ok : True := by sorry',
      },
      new AbortController().signal
    );
    assert.match(message!.message, /already running/);
  } finally {
    await release();
  }
});

test('a matching advisory display refusal survives the provider deadline', {
  skip: !process.env.COLDHARVEST_TEST_LEAN_ROOT,
  timeout: 240_000,
}, async (t) => {
  const { checkStatement, checkStatementSubmission, prepareStatementCheck } = await import(
    '../src/launch/statement-check.ts'
  );
  const { ensureVerificationToolchain } = await import('../src/launch/verification-toolchain.ts');
  const toolchain = await ensureVerificationToolchain({
    root: process.env.COLDHARVEST_TEST_LEAN_ROOT!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const { directory } = await prepared('solve_preparation');
  const dispatch = path.join(directory, 'dispatch.json');
  await fs.writeFile(dispatch, JSON.stringify({ startedAt: new Date().toISOString() }), { mode: 0o600 });
  await prepareStatementCheck(directory, toolchain, [], 240_000);
  const contextPath = path.join(directory, 'statement-check-context.json');
  const context = await fs.readFile(contextPath, 'utf8');
  const draft = {
    kind: 'verify_statement',
    declaration: 'main',
    relativePath: 'Main.lean',
    source: 'module\npublic theorem main (f : Nat → Nat) (g : {n : Nat} → Nat) : f 0 = @g 0 → True := by sorry\n',
  };
  // #65: the check names the cause and gives the same repair hint as a refused submission.
  const [check] = await checkStatement(directory, draft, t.signal);
  assert.match(check!.message, /grouped binder types/);
  assert.match(check!.message, /distinct named project defs/);
  const verdict = (await fs.readdir(directory)).find((name) => name.startsWith('statement-display-verdict-'));
  assert.ok(verdict);
  const corrupt = (await prepared('solve_preparation')).directory;
  await fs.writeFile(path.join(corrupt, 'dispatch.json'), JSON.stringify({ startedAt: new Date().toISOString() }), {
    mode: 0o600,
  });
  await fs.writeFile(path.join(corrupt, 'statement-check-context.json'), context, { mode: 0o600 });
  await fs.writeFile(path.join(corrupt, verdict), '{', { mode: 0o600 });
  assert.match((await checkStatementSubmission(corrupt, draft, t.signal, false))!.reply, /grouped binder types/);
  await fs.writeFile(dispatch, JSON.stringify({ startedAt: new Date(Date.now() - 240_000).toISOString() }));
  // A different draft or prepared context cannot reuse the old refusal.
  assert.equal(
    await checkStatementSubmission(directory, { ...draft, source: draft.source + '\n' }, t.signal, false),
    null
  );
  await fs.writeFile(contextPath, context + '\n');
  assert.equal(await checkStatementSubmission(directory, draft, t.signal, false), null);
  await fs.writeFile(contextPath, context);
  const refusal = await checkStatementSubmission(directory, draft, t.signal, false);
  assert.equal(refusal?.issue.rule, 'statement_display_limit');
  assert.match(refusal!.reply, /grouped binder types/);
  assert.match(refusal!.reply, /distinct named project defs/);
});

test('#65: a grouped-binder draft restated with distinct named defs passes the approval display', {
  skip: !process.env.COLDHARVEST_TEST_LEAN_ROOT,
  timeout: 240_000,
}, async (t) => {
  const { checkStatement, prepareStatementCheck } = await import('../src/launch/statement-check.ts');
  const { ensureVerificationToolchain } = await import('../src/launch/verification-toolchain.ts');
  const toolchain = await ensureVerificationToolchain({
    root: process.env.COLDHARVEST_TEST_LEAN_ROOT!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const { directory } = await prepared('solve_preparation');
  await fs.writeFile(path.join(directory, 'dispatch.json'), JSON.stringify({ startedAt: new Date().toISOString() }), {
    mode: 0o600,
  });
  await prepareStatementCheck(directory, toolchain, [], 240_000);
  const draft = (source: string) => ({
    kind: 'verify_statement',
    declaration: 'main',
    relativePath: 'Main.lean',
    source,
  });
  const [grouped] = await checkStatement(
    directory,
    draft('module\npublic theorem main (f : Nat → Nat) (g : {n : Nat} → Nat) : f 0 = @g 0 → True := by sorry\n'),
    t.signal
  );
  assert.match(grouped!.message, /grouped binder types/);
  // Separate parentheses were already used above. The hint's restatement gives each domain its own def.
  assert.deepEqual(
    await checkStatement(
      directory,
      draft(
        'module\n@[expose] public def Step : Type := Nat → Nat\n@[expose] public def Pick : Type := {_n : Nat} → Nat\n' +
          'public theorem main (f : Step) (g : Pick) : f 0 = @g 0 → True := by sorry\n'
      ),
      t.signal
    ),
    []
  );
});

test('CH-124192: the drafter can repair ambiguous section parameters within the same four checks', {
  skip: !process.env.COLDHARVEST_TEST_LEAN_ROOT,
  timeout: 240_000,
}, async (t) => {
  const { checkStatement, prepareStatementCheck, readStatementDisplayRepair } = await import(
    '../src/launch/statement-check.ts'
  );
  const { ensureVerificationToolchain } = await import('../src/launch/verification-toolchain.ts');
  const toolchain = await ensureVerificationToolchain({
    root: process.env.COLDHARVEST_TEST_LEAN_ROOT!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const { directory } = await prepared('solve_preparation');
  await fs.writeFile(path.join(directory, 'dispatch.json'), JSON.stringify({ startedAt: new Date().toISOString() }), {
    mode: 0o600,
  });
  await prepareStatementCheck(directory, toolchain, [], 240_000);
  const check = (body: string) =>
    checkStatement(
      directory,
      {
        kind: 'verify_statement',
        declaration: 'main',
        relativePath: 'Main.lean',
        source: 'import Mathlib.Data.Nat.Basic\n' + body + '\ntheorem main : (chosen : Nat) = 0 := by sorry\n',
      },
      t.signal
    );
  const ambiguous = 'variable {A : Type} [Inhabited A] [BEq A]\ndef chosen : A := default';
  const [notice] = await check(ambiguous);
  assert.match(notice!.message, /section binders directly on chosen/);
  assert.equal(await readStatementDisplayRepair(directory), null);
  const explicit = 'def chosen {A : Type} [Inhabited A] : A := default';
  assert.deepEqual(await check(explicit), []);
  // Cached successes still use calls. No display repair, extra execution or extra allowance.
  assert.deepEqual(await check(explicit), []);
  assert.deepEqual(await check(explicit), []);
  assert.match((await check(explicit))[0]!.message, /four statement checks/);
});

test('CH-125565: check_statement explains the project inductive and accepts a transparent redraft', {
  skip: !process.env.COLDHARVEST_TEST_LEAN_ROOT,
  timeout: 240_000,
}, async (t) => {
  const { checkStatement, prepareStatementCheck, readStatementDisplayRepair } = await import(
    '../src/launch/statement-check.ts'
  );
  const { ensureVerificationToolchain } = await import('../src/launch/verification-toolchain.ts');
  const toolchain = await ensureVerificationToolchain({
    root: process.env.COLDHARVEST_TEST_LEAN_ROOT!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const { directory } = await prepared('solve_preparation');
  await fs.writeFile(path.join(directory, 'dispatch.json'), JSON.stringify({ startedAt: new Date().toISOString() }), {
    mode: 0o600,
  });
  await prepareStatementCheck(directory, toolchain, [], 240_000);
  const check = (definition: string) =>
    checkStatement(
      directory,
      {
        kind: 'verify_statement',
        declaration: 'main',
        relativePath: 'Main.lean',
        source:
          'module\n@[expose] public section\n' +
          definition +
          '\ndef Hidden (n : Nat) : Prop := Law n\ntheorem main (n : Nat) (h : Hidden n) : Law n := by sorry\n',
      },
      t.signal
    );
  const [notice] = await check('structure Law (n : Nat) : Prop where\n  zero : n = 0\n  refl : n = n');
  assert.match(notice!.message, /restatement and joint witness.*Law.*transparent predicates.*definitional equality/);
  assert.equal(await readStatementDisplayRepair(directory), null);
  assert.deepEqual(await check('def Law (n : Nat) : Prop := n = 0 ∧ n = n'), []);
});

test('a disconnect during statement inspection preserves the draft without accepting it', async () => {
  const { directory, request } = await prepared('solve_preparation');
  request.task.launch.outputRole = 'verify_statement';
  request.task.launch.grammar = modelOutputGrammar('verify_statement', 'anthropic', 'subscription');
  request.task.launch.statementCheck = true;
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  await fs.writeFile(path.join(directory, 'statement-check-context.json'), JSON.stringify({ displayRepair: true }), {
    mode: 0o600,
  });
  const draft = {
    kind: 'verify_statement',
    declaration: 'main',
    relativePath: 'Main.lean',
    source: 'module\npublic theorem main : True := by sorry\n',
  };
  // Close stdin immediately after delivering the complete tool call.
  await exchange(directory, [call(1, draft)]);
  const { readPendingStatementSubmission } = await import('../src/launch/statement-check.ts');
  assert.deepEqual(await readPendingStatementSubmission(directory), draft);
  assert.equal((await readSubmissions(directory)).output, undefined);
});

test('an older statement preparation retains an accepted submit on immediate EOF', async () => {
  const { directory, request } = await prepared('solve_preparation');
  request.task.launch.outputRole = 'verify_statement';
  request.task.launch.grammar = modelOutputGrammar('verify_statement', 'anthropic', 'subscription');
  request.task.launch.statementCheck = true;
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  await fs.writeFile(path.join(directory, 'statement-check-context.json'), JSON.stringify({ deadlineMs: 180_000 }), {
    mode: 0o600,
  });
  const draft = {
    kind: 'verify_statement',
    declaration: 'main',
    relativePath: 'Main.lean',
    source: 'module\npublic theorem main : True := by sorry\n',
  };
  await exchange(directory, [call(1, draft)]);
  assert.deepEqual(await readSubmissions(directory), { calls: 1, accepted: 1, rejected: 0, output: draft });
  await exchange(directory, [call(2, { ...draft, source: draft.source + '-- later\n' })]);
  assert.deepEqual(await readSubmissions(directory), { calls: 2, accepted: 2, rejected: 0, output: draft });
});

test('private repair recovery refuses linked or non-private submission artifacts', async () => {
  const { directory } = await prepared('solve_preparation');
  const output = path.join(directory, acceptedSubmissionFile);
  const log = path.join(directory, submissionLogFile);
  const outside = path.join(path.dirname(directory), 'unrelated.json');
  await fs.writeFile(outside, '{}', { mode: 0o600 });
  await fs.symlink(outside, output);
  await assert.rejects(readSubmissions(directory, false, { privateFiles: true }));
  await fs.unlink(output);
  await fs.writeFile(output, '{}', { mode: 0o600 });
  await fs.writeFile(log, '', { mode: 0o644 });
  await fs.chmod(log, 0o644);
  await assert.rejects(readSubmissions(directory, false, { privateFiles: true }));
  await fs.chmod(log, 0o600);
  const session = path.join(directory, '.native-session');
  await fs.mkdir(session, { mode: 0o700 });
  const fingerprint = path.join(session, 'credential-fingerprint.json');
  await fs.symlink(outside, fingerprint);
  await assert.rejects(readSubmissions(directory, true, { privateFiles: true }));
  await fs.unlink(fingerprint);
  const { writeCredentialFingerprint } = await import('../src/providers/credential-fingerprint.ts');
  await writeCredentialFingerprint(directory, 'SYNTHETIC-only-fixture-key');
  assert.deepEqual(await readSubmissions(directory, true, { privateFiles: true }), {
    calls: 1,
    accepted: 1,
    rejected: 0,
    output: {},
  });
  await fs.writeFile(output, JSON.stringify('SYNTHETIC-only-fixture-key'));
  await assert.rejects(readSubmissions(directory, true, { privateFiles: true }), /Private account data/);
});

test('reconnecting before the repair reply replays it, then an unchanged follow-up ends the tool repair', async () => {
  const { directory, request } = await prepared('solve_preparation');
  request.task.launch.outputRole = 'verify_statement';
  request.task.launch.grammar = modelOutputGrammar('verify_statement', 'anthropic', 'subscription');
  request.task.launch.statementCheck = true;
  const write = (file: string, value: unknown) =>
    fs.writeFile(path.join(directory, file), JSON.stringify(value), { mode: 0o600 });
  const draft = {
    kind: 'verify_statement',
    declaration: 'main',
    relativePath: 'Main.lean',
    source: 'module\npublic theorem main : True := by sorry\n',
  };
  const feedback = 'rejected\nsource: statement_display_limit\nSynthetic complete-display refusal.';
  await write('prepared.json', { request });
  await write('statement-check-context.json', { displayRepair: true });
  await write('statement-display-repair.json', { draft, cause: 'Synthetic complete-display refusal.', feedback });

  async function submit(id: number) {
    const { command, args } = submitServerCommand(directory);
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = new Promise((resolve) => child.once('close', resolve));
    try {
      const lines = createInterface({ input: child.stdout });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...call(id, draft) }) + '\n');
      const response = await lines[Symbol.asyncIterator]().next();
      assert.ok(response.value);
      return JSON.parse(response.value).result.content[0].text;
    } finally {
      child.stdin.end();
      assert.equal(await closed, 0);
    }
  }

  assert.equal(await submit(1), feedback);
  assert.equal((await readSubmissions(directory)).output, undefined);
  // A second new server observes the recorded reply and accepts one last attempt.
  assert.equal(await submit(1), 'accepted');
  assert.deepEqual(await readSubmissions(directory), { calls: 2, accepted: 1, rejected: 1, output: draft });
});

test('CH-110 statement diagnostics precede the one accepted submit and four calls persist across tool restarts', {
  skip: !process.env.COLDHARVEST_TEST_LEAN_ROOT,
  timeout: 240_000,
}, async (t) => {
  const { prepareStatementCheck } = await import('../src/launch/statement-check.ts');
  const { ensureVerificationToolchain } = await import('../src/launch/verification-toolchain.ts');
  const { freezeVerificationType } = await import('../src/launch/verification-checker.ts');
  const toolchain = await ensureVerificationToolchain({
    root: process.env.COLDHARVEST_TEST_LEAN_ROOT!,
    signal: t.signal,
    confirm: async () => false,
  });
  assert.ok(toolchain);
  const { directory, request } = await prepared('solve_preparation');
  request.task.launch.outputRole = 'verify_statement';
  request.task.launch.grammar = modelOutputGrammar('verify_statement', 'anthropic', 'subscription');
  request.task.launch.statementCheck = true;
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  await fs.writeFile(path.join(directory, 'dispatch.json'), JSON.stringify({ startedAt: new Date().toISOString() }));
  await prepareStatementCheck(directory, toolchain, [], 200_000);
  const stored = await fs.readFile(path.join(directory, 'statement-check-context.json'));
  await prepareStatementCheck(
    directory,
    toolchain,
    [{ relativePath: 'New.lean', module: 'New', bytes: Buffer.from('module'), sha256: 'a'.repeat(64) }],
    200_000
  );
  assert.deepEqual(await fs.readFile(path.join(directory, 'statement-check-context.json')), stored);
  const body = (sum: string) => ({
    kind: 'verify_statement',
    relativePath: 'CH110.lean',
    declaration: 'sumBound',
    scope: null,
    source:
      'module\npublic import Mathlib.Algebra.BigOperators.Group.Finset.Basic\npublic import Mathlib.Data.Fintype.Fin\npublic import Mathlib.Algebra.Group.Nat.Defs\nopen scoped BigOperators\npublic theorem sumBound (n : Nat) (b : Fin 3 → Nat) : (∑ i : Fin 3, ' +
      sum +
      ') ≤ 3 * n := by sorry\n',
  });
  async function check(draft: unknown) {
    // Start a new MCP process for each call, as a reconnecting native harness may do.
    const { command, args } = submitServerCommand(directory);
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], signal: t.signal });
    const closed = new Promise((resolve) => child.once('close', resolve));
    const lines = createInterface({ input: child.stdout });
    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'check_statement', arguments: draft },
        }) + '\n'
      );
      const result = await lines[Symbol.asyncIterator]().next();
      assert.ok(result.value);
      return JSON.parse(JSON.parse(result.value).result.content[0].text).diagnostics;
    } finally {
      child.stdin.end();
      await closed;
    }
  }
  const first = await check(body('n - b i'));
  assert.deepEqual(Object.keys(first[0]).sort(), ['column', 'file', 'line', 'message']);
  assert.equal(first[0].file, 'CH110.lean');
  assert.equal(first[0].line, 6);
  assert.ok(first[0].column > 0);
  assert.match(first[0].message, /Unknown identifier .*i/);
  const corrected = body('(n - b i)');
  assert.deepEqual(await check(corrected), []);
  const forbidden = await check({ ...corrected, source: 'module\naxiom bad : True\n' });
  assert.equal(forbidden[0].line, 2);
  assert.match(forbidden[0].message, /Forbidden Lean source mechanism: axiom/);
  const mismatch = await check({ ...corrected, source: 'module\npublic def bad : Nat := true\n' });
  assert.match(mismatch[0].message, /Bool[\s\S]*Nat/);
  assert.match((await check(corrected))[0].message, /four statement checks/);
  assert.equal((await readSubmissions(directory)).calls, 0);
  const { command, args } = submitServerCommand(directory);
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], signal: t.signal });
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    const lines = createInterface({ input: child.stdout });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...call(2, corrected) }) + '\n');
    const result = await lines[Symbol.asyncIterator]().next();
    assert.ok(result.value);
    assert.equal(JSON.parse(result.value).result.content[0].text, 'accepted');
  } finally {
    child.stdin.end();
    await closed;
  }
  assert.equal((await readSubmissions(directory)).calls, 1);
  assert.deepEqual((await readSubmissions(directory)).output, corrected);
  const project = await fs.mkdtemp(path.join(directory, 'post-submit-'));
  await fs.writeFile(path.join(project, corrected.relativePath), corrected.source);
  const frozen = await freezeVerificationType(
    { leanPath: project, scratchRoot: directory, toolchain, signal: t.signal },
    corrected.declaration,
    corrected.relativePath
  );
  assert.equal(frozen.frozen.declaration, corrected.declaration);
});

test('paid submit declines private account data before writing and checks the accepted value on recovery', async () => {
  const { directory, request } = await prepared();
  const { nativeKeyEnvironment } = await import('../src/providers/process.ts');
  request.task.model.mode = 'api_key';
  const marker = 'fixture-private-account-value';
  await nativeKeyEnvironment({}, request.task.model, marker, directory, 'dispatch');
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  const clean = novelty();
  const sensitive = { ...clean, summary: 'The report included ' + marker };
  const [refused, accepted] = await exchange(directory, [call(1, sensitive), call(2, clean)]);
  assert.equal(refused?.result.isError, true);
  assert.match(refused?.result.content[0].text, /private account data/i);
  assert.ok(accepted?.result && !accepted.result.isError);
  assert.deepEqual((await readSubmissions(directory, true)).output, clean);
  for (const name of [submissionLogFile, acceptedSubmissionFile, '.native-session/credential-fingerprint.json'])
    assert(!(await fs.readFile(path.join(directory, name))).includes(marker));
  await fs.writeFile(path.join(directory, acceptedSubmissionFile), JSON.stringify(sensitive));
  await assert.rejects(readSubmissions(directory, true), /private account data/i);
});

test('scout latency (L2): a scout whose only fault is menu notes is accepted without them, and told which were dropped', async () => {
  const recorded = JSON.parse(
    await fs.readFile(new URL('./fixtures/submit-rejections/scout-menu-notes-undated.json', import.meta.url), 'utf8')
  );
  const { directory, request } = await prepared('scout');
  const launch = (request.task as any).launch;
  launch.context = outputContextSchema.parse({ ...launch.context, ...recorded.context });
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  // The recorded dogfood submission: two undated heavily_attempted notes, everything else valid.
  const sent = structuredClone(recorded.output);
  const replies = await exchange(directory, [call(1, sent)]);
  const reply = replies[0]!.result;
  assert.equal(reply.isError, undefined);
  assert.match(
    reply.content[0].text,
    /^accepted\nDropped 2 menu notes that break the notes rule; your picks and everything else were accepted as sent\. Do not submit again\.\n/
  );
  assert.match(
    reply.content[0].text,
    /outcome\.menuNotes\.0 \(partId "synthetic-source:problems\/4#main#a"\): heavily_attempted needs/
  );
  // The output is the submission without those notes; the picks and the other notes are as sent.
  const output = JSON.parse(await fs.readFile(path.join(directory, acceptedSubmissionFile), 'utf8'));
  const kept = structuredClone(sent);
  kept.outcome.menuNotes = sent.outcome.menuNotes.filter(
    (note: { disposition: string; sources: { date?: string | null }[] }) =>
      !(note.disposition === 'heavily_attempted' && !note.sources.some((source) => source.date))
  );
  assert.deepEqual(output, kept);
  assert.deepEqual(output.outcome.picks, sent.outcome.picks);
  assert.deepEqual(submissionIssues(launch, output), []);
  const log = (await fs.readFile(path.join(directory, submissionLogFile), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    log.map(({ accepted, output, droppedNotes, issues }) => ({ accepted, output, droppedNotes, issues })),
    [{ accepted: true, output: true, droppedNotes: 2, issues: [] }]
  );
  const read = await readSubmissions(directory, false);
  assert.ok('output' in read);
  // A pick fault is still a rejection, with nothing dropped: the model fixes its picks.
  const second = await prepared('scout');
  const secondLaunch = (second.request.task as any).launch;
  secondLaunch.context = outputContextSchema.parse({ ...secondLaunch.context, ...recorded.context });
  await fs.writeFile(path.join(second.directory, 'prepared.json'), JSON.stringify({ request: second.request }));
  const picks = structuredClone(recorded.output);
  picks.outcome.picks.push(structuredClone(picks.outcome.picks[0]));
  const refused = (await exchange(second.directory, [call(1, picks)]))[0]!.result;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /^rejected\n/);
  await assert.rejects(fs.readFile(path.join(second.directory, acceptedSubmissionFile)));
});

test('a LaTeX command whose loss is certain is put back when the broken text is accepted (CH-55532)', async () => {
  const { directory } = await prepared();
  const lost = {
    ...novelty(),
    explanation: 'Let \frac{a}{\beta} be\nat most \rho\to 0,\tas \theta grows; \fracab stays.',
  };
  const mended = {
    ...lost,
    explanation: 'Let \\frac{a}{\\beta} be\nat most \\rho\to 0,\tas \\theta grows; \fracab stays.',
  };
  // The session ends after a refusal: the fallback output is mended as well.
  await exchange(directory, [call(1, lost)]);
  assert.deepEqual((await readSubmissions(directory, false)).output, mended);
  const [, third] = await exchange(directory, [call(2, lost), call(3, lost)]);
  assert.match(third!.result.content[0].text, /^accepted\n.*could be recognized were restored/u);
  const read = await readSubmissions(directory, false);
  assert.deepEqual([read.output, read.provisional, read.accepted], [mended, undefined, 1]);
});

test('only certain losses are read as LaTeX', () => {
  for (const [text, repaired] of [
    // Without a certain loss beside them, tabs and line breaks are text.
    ['a\to b\nabla', 'a\to b\nabla'],
    ['first line\r\nrho', 'first line\r\nrho'],
    ['\bad', '\bad'],
    // `\nu` and `\ne` read as a line break and a word; they are left.
    ['\rangle and\nu = 1, \nabla f \neq 0', '\\rangle and\nu = 1, \\nabla f \neq 0'],
    // Words that a line or a column can start with never become the command that says the opposite.
    ...['exists', 'parallel', 'mid', 'leq', 'geq', 'subseteq', 'eq'].map((word) => [
      `\frac12 and\n${word} x`,
      `\\frac12 and\n${word} x`,
    ]),
    ...['an', 'o', 'au', 'op', 'ext', 'binom'].map((word) => [`\beta,\t${word} x`, `\\beta,\t${word} x`]),
  ])
    assert.equal(repairLatex(text), repaired);
  assert.deepEqual(repairLatex({ a: ['\beta'], b: 1, c: null }), { a: ['\\beta'], b: 1, c: null });
});

test('#179: research text with a decoded LaTeX escape is sent back twice, then accepted as sent', async () => {
  const { directory, request } = await prepared();
  const launch = (request.task as any).launch;
  // `\frac` written with one backslash in the tool call's JSON arrives as a form feed and "rac".
  const lost = { ...novelty(), explanation: 'The ratio \fracab holds.' };
  // A refusal for another rule is not one for control characters alone: it does not count.
  const mixed = { ...lost, targetVersionId: fixtureId(9) };
  const [refusedMixed] = await exchange(directory, [call(1, mixed)]);
  assert.match(refusedMixed!.result.content[0].text, /^rejected\n\(root\): input_references/u);
  // The session ends after one refusal: the refused answer is still the output, provisionally.
  const [refusedOnce] = await exchange(directory, [call(2, lost)]);
  assert.equal(refusedOnce!.result.isError, true);
  const early = await readSubmissions(directory, false);
  assert.deepEqual([early.output, early.provisional, early.accepted], [lost, true, 0]);
  const first = [refusedOnce!, ...(await exchange(directory, [call(3, lost)]))];
  for (const reply of first) {
    assert.equal(reply.result.isError, true);
    assert.equal(
      reply.result.content[0].text,
      'rejected\nexplanation: text_control_character — this text holds a control character, usually a LaTeX command written with one backslash in the tool call’s JSON (\\frac is read as a form feed and "rac", \\beta as a backspace and "eta"). Write every LaTeX backslash as two backslashes in the JSON (\\\\frac, \\\\beta) and submit again.'
    );
  }
  // The count survives a restart of the server: the third such submit is accepted as sent and does not stall the run.
  const [third] = await exchange(directory, [call(4, lost)]);
  assert.equal(third!.result.isError, undefined);
  assert.match(
    third!.result.content[0].text,
    /^accepted\nYour text still held control characters.*Do not submit again\.$/u
  );
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, acceptedSubmissionFile), 'utf8')), lost);
  const log = (await fs.readFile(path.join(directory, submissionLogFile), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    log.map(({ accepted, output, acceptedWithControlCharacters, provisional }) => [
      accepted,
      output,
      acceptedWithControlCharacters,
      provisional,
    ]),
    [
      [false, false, undefined, undefined],
      [false, false, undefined, true],
      [false, false, undefined, true],
      [true, true, true, undefined],
    ]
  );
  const read = await readSubmissions(directory, false);
  assert.deepEqual([read.output, read.provisional], [lost, undefined]);
  // Stopped before the acceptance's line arrived: it is restored from its file with its mark.
  const lines = (await fs.readFile(path.join(directory, submissionLogFile), 'utf8')).trim().split('\n');
  const outputBytes = await fs.readFile(path.join(directory, acceptedSubmissionFile));
  const provisionalBytes = await fs.readFile(path.join(directory, provisionalSubmissionFile));
  const shape = (restored: ReturnType<typeof reconcileSubmissions>['lines']) =>
    restored.map(({ accepted, provisional, acceptedWithControlCharacters, issues }) => [
      accepted,
      provisional,
      acceptedWithControlCharacters,
      issues.map(({ rule }) => rule),
    ]);
  assert.deepEqual(
    shape(reconcileSubmissions(lines.slice(0, 3).join('\n') + '\n', outputBytes, provisionalBytes).lines),
    [
      [false, undefined, undefined, ['input_references']],
      [false, true, undefined, ['text_control_character']],
      [false, true, undefined, ['text_control_character']],
      [true, undefined, true, []],
    ]
  );
  // Stopped before a refusal's line arrived: the provisional value is restored as that refusal, and is the output.
  const restored = reconcileSubmissions(lines.slice(0, 1).join('\n') + '\n', null, provisionalBytes);
  assert.deepEqual(shape(restored.lines), [
    [false, undefined, undefined, ['input_references']],
    [false, true, undefined, ['text_control_character']],
  ]);
  // Only one refusal is on record there, so a restored acceptance would carry no mark.
  assert.deepEqual(shape(reconcileSubmissions(restored.text, outputBytes, provisionalBytes).lines).at(-1), [
    true,
    undefined,
    undefined,
    [],
  ]);
  // A model that fixes its escapes is accepted on the next call, and the accepted value, not the provisional one, is
  // the output.
  const second = await prepared();
  const replies = await exchange(second.directory, [call(1, lost), call(2, novelty())]);
  assert.deepEqual(
    replies.map(({ result }) => result.isError),
    [true, undefined]
  );
  const fixed = await readSubmissions(second.directory, false);
  assert.deepEqual([fixed.output, fixed.provisional], [novelty(), undefined]);
  // Line feeds, tabs and CRLF are text; a lone CR, DEL and the other C0 controls are named, each by its path.
  for (const text of ['Line one.\nLine two.', 'Cell\tcell.', 'Windows line.\r\nNext.'])
    assert.deepEqual(submissionIssues(launch, { ...novelty(), explanation: text }), []);
  for (const text of ['\rho', 'x\u007fy', '\u001b[0m', '\beta'])
    assert.deepEqual(submissionIssues(launch, { ...novelty(), explanation: text }), [
      { path: 'explanation', rule: 'text_control_character' },
    ]);
  // Roles outside research text are not read: publish has its own rules, and Lean and screening output are not text.
  for (const role of ['publish', 'formalize', 'scout', 'verify_statement', 'helper'] as const)
    assert.deepEqual(controlCharacterIssues(role, { note: 'x\fy' }), []);
  for (const role of [
    'compact_solve',
    'inline_solve',
    'critique',
    'novelty',
    'novelty_check',
    'verify_review',
  ] as const)
    assert.deepEqual(controlCharacterIssues(role, { a: [{ b: 'x\fy' }] }), [
      { path: 'a.0.b', rule: 'text_control_character' },
    ]);
});

test('CH-55352: submit refuses a Lean file over the execution’s per-file evidence limit, read from its profile', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  const executions = path.join(f.root, 'v1', 'executions');
  const directory = path.join(executions, f.request.executionId);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const request = structuredClone(f.request) as any;
  request.task.launch.outputRole = 'formalize';
  request.task.launch.grammar = modelOutputGrammar('formalize', 'anthropic', request.task.model.mode);
  // A smaller limit than the contract's 4 MiB, so the case stays small: the profile's own limit is the one applied.
  request.task.profile = { ...request.task.profile, computation: { limits: { maxFileBytes: 1024 * 1024 } } };
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  const scratch = path.join(f.root, 'v1', 'scratch', f.request.executionId);
  await fs.mkdir(scratch, { recursive: true });
  // A generated certificate, as the owner's ShortData.lean was: valid Lean, one module, too large to keep.
  const data = (count: number) => 'module\n\npublic def table : List Nat := [' + '7, '.repeat(count) + '0]\n';
  await fs.writeFile(path.join(scratch, 'Data.lean'), data(500_000));
  await fs.writeFile(path.join(scratch, 'Main.lean'), 'module\n\ntheorem main : True := trivial\n');
  const output = { kind: 'formalize', summary: 'Synthetic proof.', files: ['Data.lean', 'Main.lean'] };
  const [refused] = await exchangeInTurn(directory, [call(1, output)]);
  assert.equal(refused!.result.isError, true, JSON.stringify(refused));
  const text: string = refused!.result.content[0].text;
  assert.match(text, /^rejected\nfiles: the final check runs this source audit .* fail it or its evidence limits/u);
  assert.match(
    text,
    /\n {2}Data\.lean: 1,500,043 bytes is over the 1 MiB evidence limit for one Lean file, so the final check would never receive it\. Split it into modules of at most 1 MiB each\.\n/u
  );
  assert.doesNotMatch(text, /Main\.lean/u);
  // Split within the limit, the same submission is accepted.
  await fs.writeFile(path.join(scratch, 'Data.lean'), data(200_000));
  await fs.writeFile(path.join(scratch, 'Data2.lean'), data(200_000));
  const [accepted] = await exchangeInTurn(directory, [call(2, output)]);
  assert.equal(accepted!.result.isError, undefined, JSON.stringify(accepted));
});

test('verify V1 (CH-119): submit refuses a formalizer project that fails the source audit, in the checker’s words', async () => {
  const f = await nativeFixture(roots, 'anthropic');
  const executions = path.join(f.root, 'v1', 'executions');
  const directory = path.join(executions, f.request.executionId);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const request = structuredClone(f.request) as any;
  request.task.launch.outputRole = 'formalize';
  request.task.launch.grammar = modelOutputGrammar('formalize', 'anthropic', request.task.model.mode);
  await fs.writeFile(path.join(directory, 'prepared.json'), JSON.stringify({ request }));
  // The project lives in the execution's scratch directory, beside the executions root.
  const scratch = path.join(f.root, 'v1', 'scratch', f.request.executionId);
  await fs.mkdir(path.join(scratch, 'Proof'), { recursive: true });
  await fs.mkdir(path.join(scratch, '.lake'), { recursive: true });
  // V3: a top-level instance is accepted in a proof file; a dot directory is never project source.
  await fs.writeFile(path.join(scratch, 'Main.lean'), 'module\ninstance finiteT : Inhabited Nat := ⟨0⟩\n');
  await fs.writeFile(path.join(scratch, 'Proof', 'Gap.lean'), 'module\n\naxiom gap : False\n');
  await fs.writeFile(path.join(scratch, 'Proof', 'Opt.lean'), 'set_option maxHeartbeats 0\n');
  await fs.writeFile(path.join(scratch, '.lake', 'Ignored.lean'), 'axiom ignored : False\n');
  // Links out of the working directory are never followed, to a file or to a directory.
  const outside = path.join(f.root, 'v1', 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'Leaked.lean'), 'axiom leaked : False\n');
  await fs.symlink(path.join(outside, 'Leaked.lean'), path.join(scratch, 'Linked.lean'));
  await fs.symlink(outside, path.join(scratch, 'LinkedDir'));
  const output = { kind: 'formalize', summary: 'Synthetic proof.', files: ['Main.lean', 'Proof/Gap.lean'] };
  // A harness that closes the tool before the audit's verdict still has the call recorded.
  assert.deepEqual(await exchange(directory, [call(1, output)]), []);
  assert.deepEqual(await readSubmissions(directory), { calls: 1, accepted: 0, rejected: 1 });
  const [refused] = await exchangeInTurn(directory, [call(2, output)]);
  assert.equal(refused!.result.isError, true, JSON.stringify(refused));
  const text: string = refused!.result.content[0].text;
  assert.match(text, /^rejected\nfiles: the final check runs this source audit on every Lean file before it builds/);
  assert.match(
    text,
    /\n {2}Proof\/Gap\.lean:3: Forbidden Lean source mechanism: axiom\. Remove the reserved mechanism\./
  );
  assert.match(text, /\n {2}Proof\/Opt\.lean:1: Forbidden Lean source mechanism: set_option\./);
  assert.match(text, /\nFix every listed file, check it again with check-lean\.sh, and submit again\.$/);
  assert.doesNotMatch(text, /Main\.lean|Ignored|Link|leaked/);
  assert.deepEqual(await readSubmissions(directory), { calls: 2, accepted: 0, rejected: 2 });
  const lines = (await fs.readFile(path.join(directory, submissionLogFile), 'utf8')).trim().split('\n');
  for (const line of lines) assert.deepEqual(JSON.parse(line).issues, [{ path: 'files', rule: 'verify_source_audit' }]);
  // Repaired, the same submission is accepted and is the output.
  await fs.writeFile(path.join(scratch, 'Proof', 'Gap.lean'), 'module\n\ntheorem gap : True := trivial\n');
  await fs.rm(path.join(scratch, 'Proof', 'Opt.lean'));
  const [accepted] = await exchangeInTurn(directory, [call(3, output)]);
  assert.equal(accepted!.result.isError, undefined, JSON.stringify(accepted));
  assert.deepEqual((await readSubmissions(directory)).output, output);
  // A later call that breaks the audit is told so; the first accepted output stays the output.
  await fs.writeFile(path.join(scratch, 'Proof', 'Gap.lean'), 'module\n\naxiom gap : False\n');
  const later = { ...output, summary: 'Edited after acceptance.' };
  const [broken] = await exchangeInTurn(directory, [call(4, later)]);
  assert.equal(broken!.result.isError, true);
  assert.match(broken!.result.content[0].text, /Proof\/Gap\.lean:3: Forbidden Lean source mechanism: axiom/);
  assert.deepEqual(await readSubmissions(directory), { calls: 4, accepted: 1, rejected: 3, output });
});
