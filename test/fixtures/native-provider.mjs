#!/usr/bin/env node
// Synthetic native executable only. Never imports a provider SDK or opens a network connection.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { researchOutput, parallelSolveBarrier } from './research-output.mjs';
// Issue 46 B03: a result may be per-outcome anyOf branches; every branch names the same result kind.
const resultKinds = (schema) => { const result = schema.properties.result; return [...new Set((result.anyOf ?? [result]).flatMap((branch) => branch.properties.kind.enum))]; };
const root = path.dirname(fileURLToPath(import.meta.url));
const scenario = JSON.parse(fs.readFileSync(path.join(root, 'scenario.json'), 'utf8'));
// A computation solve runs in <invocation>/scratch/<execution>; its evidence is <invocation>/executions/<execution>.
const evidence = fs.existsSync(path.join(process.cwd(), 'prepared.json')) || !fs.existsSync(path.join(process.cwd(), '..', '..', 'executions'))
  ? process.cwd() : path.join(process.cwd(), '..', '..', 'executions', path.basename(process.cwd()));
let prepared;
// go-v2 (launch) runs: the request carries its own grammar, and the scenario gives the output as returned.
const launch = fs.existsSync(path.join(evidence, 'prepared.json'))
  ? (JSON.parse(fs.readFileSync(path.join(evidence, 'prepared.json'), 'utf8')).request.task.launch ?? null) : null;
// A launch scenario that names no input takes the prepared request's, as an installed scenario does.
if (launch && scenario.system === undefined) {
  const request = JSON.parse(fs.readFileSync(path.join(evidence, 'prepared.json'), 'utf8')).request;
  Object.assign(scenario, { model: request.task.model.modelId, effort: request.task.model.effort, system: request.system, user: request.user });
}
// R1c: a repair session. It has no tools and its own input (the task, the refused output, what was wrong),
// so nothing of the first session's scenario applies to it except what `repairs` gives for this turn.
if (launch?.repair) {
  const request = JSON.parse(fs.readFileSync(path.join(evidence, 'prepared.json'), 'utf8')).request;
  for (const key of ['submissions', 'structuredAttempts', 'finalText', 'failedCalls', 'actions', 'omitTerminal', 'terminalStatus', 'terminalError'])
    delete scenario[key];
  Object.assign(scenario, { mode: 'no_retrieval', toolCalls: 0 }, scenario.repairs?.[launch.repair - 2] ?? {},
    { model: request.task.model.modelId, effort: request.task.model.effort, system: request.system, user: request.user });
}
// A packaged go-v2 scenario cannot be rewritten per task, so it names one scenario per model-facing role
// (`launchRoles`). The identities an answer must bind come from the request's own output context:
// The placeholders include target, result and snapshot IDs and the record candidate digest. A `findingTemplate` is
// answered once per finding the critic was given.
if (launch && scenario.launchRoles) {
  let chosen = scenario.launchRoles[launch.outputRole];
  assert(chosen, `The packaged scenario has no answer for ${launch.outputRole}.`);
  // Installed regressions vary the provider answer from the actual prompt, without replacing the client.
  const snapshot = JSON.parse(fs.readFileSync(path.join(evidence, 'prepared.json'), 'utf8'));
  if (launch.outputRole === 'novelty_check') prepared = snapshot;
  const request = snapshot.request;
  const match = chosen.cases?.find((entry) => (!entry.provider || entry.provider === request.task.model.provider)
    && (!entry.effort || entry.effort === request.task.model.effort)
    && (!entry.includes || request.user.includes(entry.includes)));
  if (match) chosen = { ...chosen, ...match.scenario };
  const context = launch.context;
  const fill = (value) => {
    if (typeof value === 'string') {
      const exact = /^\{(targetVersionId|resultRevisionId|snapshotId|recordCandidateSha256)\}$/.exec(value);
      return exact ? context[exact[1]] : value;
    }
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
    return value;
  };
  Object.assign(scenario, fill(chosen));
  if (chosen.findingTemplate) {
    const findings = context.findingIds.map((findingId) => ({ ...chosen.findingTemplate, findingId }));
    scenario.research = { ...scenario.research, findings };
    // The same answer is what the model submits through the tool.
    if (scenario.submissions) scenario.submissions = scenario.submissions.map((value) => ({ ...value, findings }));
  }
}
// Client #157: a coupled GO always ranks the seed inventory. A menu scout (its output context names the menu's parts)
// answers a searched-candidates scenario with as many picks from its own menu, in sorted part order, and the triage
// the contract asks of it; a no_target answer gets the same triage. A scenario that already answers with picks, or
// gives its own triage, is used as it is. Each pick's reason carries its candidate's title, so text a test places
// there (a refused-output sentinel) still reaches the emitted answer.
if (launch?.context?.inventoryPartIds) {
  const menu = launch.context.inventoryPartIds;
  // Picks follow the menu's part ids in sorted order, so a case knows which part each rank is.
  const sorted = [...menu].sort();
  const triage = launch.context.requireInventoryTriage ? {
    rankingSummary: 'The seed significance orders these synthetic problems.',
    verdicts: menu.map((partId) => ({ partId, significanceAdjustment: 0, tractabilityAdjustment: 0, crowding: 'unknown',
      source: null, leanSuitability: 'unknown', reason: 'The seed prior matches the supplied problem.' })) } : {};
  // go-v2.27 (K3): a ranked scout's verdicts state an estimate. A pick's verdict repeats its stars, and every entry
  // not picked is rated 4 stars, so it never holds a pick back; picks of different significance come most significant
  // first (in sorted part order within one significance).
  const significance = launch.context.inventorySignificance;
  const level = (partId) => (significance ? significance[menu.indexOf(partId)] : 0);
  const ranked = (verdicts, picked = new Map()) => significance && verdicts
    ? verdicts.map((verdict) => ({ ...verdict, stars: picked.get(verdict.partId) ?? (picked.size ? 4 : 3), usableStatement: true }))
    : verdicts;
  const pick = (research) => {
    if (research?.kind !== 'scout') return research;
    if (research.outcome?.kind === 'no_target' && research.outcome.verdicts === undefined)
      return { ...research, outcome: { ...research.outcome, ...triage, ...(triage.verdicts && { verdicts: ranked(triage.verdicts) }) } };
    if (research.outcome?.kind !== 'candidates') return research;
    const candidates = research.outcome.candidates.slice(0, menu.length);
    const order = sorted.slice(0, candidates.length).sort((a, b) => level(b) - level(a));
    const picks = candidates.map((candidate, index) => ({ partId: order[index], selectionRating: candidate.selectionRating,
      reason: `A synthetic pick from the menu: ${String(candidate.title ?? 'untitled')}`.slice(0, 200) }));
    const picked = new Map(picks.map((p) => [p.partId, p.selectionRating?.stars]));
    return { ...research, outcome: { kind: 'inventory_picks', ...triage,
      ...(triage.verdicts && { verdicts: ranked(triage.verdicts, picked) }), picks } };
  };
  scenario.research = pick(scenario.research);
  if (scenario.submissions) scenario.submissions = scenario.submissions.map(pick);
}
if (scenario.outputs && fs.existsSync(path.join(evidence, 'prepared.json'))) {
  prepared = JSON.parse(fs.readFileSync(path.join(evidence, 'prepared.json'), 'utf8'));
  const request = prepared.request;
  // #41: successive target resolutions answer in order (the Nth distinct resolver task gets resolutions[N]).
  let outputs = scenario.outputs;
  if (request.task.kind === 'target_resolution' && scenario.resolutions) {
    const file = path.join(root, 'audit.ndjson');
    const earlier = new Set((fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [])
      .map(line => JSON.parse(line)).filter(row => row.role === 'target_resolution' && row.taskId !== request.task.id)
      .map(row => row.taskId));
    outputs = [...scenario.outputs, scenario.resolutions[Math.min(earlier.size, scenario.resolutions.length - 1)]];
  }
  Object.assign(scenario, { model: request.task.model.modelId, system: request.system, user: request.user,
    research: researchOutput(request, outputs, scenario.providers), ...(request.task.profile ? {effort:request.task.model.effort} : {}) });
}
if (scenario.roleModes && prepared) scenario.mode = scenario.roleModes[prepared.request.task.kind] ?? scenario.mode;
if (scenario.roleOptions && prepared) Object.assign(scenario, scenario.roleOptions[prepared.request.task.kind]);
// Issue 28 B07: a go-v1.6 computed native solve answers in the captured-solve-v1 grammar. A legacy fixture
// answer becomes files written in the research scratch (as a model would) plus an explicit selection.
{
  const task = prepared?.request.task;
  const compactSolve = task?.kind === 'solve' && ['execution-profile-v4', 'execution-profile-v5', 'execution-profile-v6', 'execution-profile-v7'].includes(task.profile?.format) &&
    task.model.mode === 'subscription' && !!task.profile.computation;
  if (!launch && compactSolve && scenario.research && !scenario.research.format && process.cwd() !== evidence) {
    const files = scenario.research.files ?? [];
    for (const file of files) fs.writeFileSync(path.join(process.cwd(), file.path), file.text);
    scenario.research = { format: 'captured-solve-v1', result: scenario.research.result, files: files.map(file => ({ path: file.path })) };
  }
}
// R6: a harness starts the CH `submit` server it was given and speaks MCP to it over stdio.
async function submitServer({ command, args }) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let next = 1;
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const request = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
  });
  assert.deepEqual((await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synthetic-harness', version: '0' } })).result.capabilities, { tools: {} });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return { request, close: () => new Promise((resolve) => { child.once('close', resolve); child.stdin.end(); }) };
}
async function checkDraftBeforeSubmit(server) {
  const draft = { ...scenario.submissions[0], source: 'module\naxiom forbidden : True\n' };
  const reply = (await server.request('tools/call', { name: 'check_statement', arguments: draft })).result;
  assert.match(reply.content[0].text, /Forbidden Lean source mechanism: axiom/);
  return { draft, reply };
}
// The accepted value is altered on disk, or both of the tool's files become unreadable, before the adapter
// reads them back.
function damageSubmitted() {
  if (scenario.unreadableWorkspaceAfterSubmit) fs.chmodSync(process.cwd(), 0);
  if (scenario.damageSubmitted === 'unreadable')
    for (const name of ['submitted.json', 'submissions.ndjson']) {
      fs.rmSync(path.join(evidence, name), { force: true });
      fs.mkdirSync(path.join(evidence, name));
    }
  else if (scenario.damageSubmitted) fs.writeFileSync(path.join(evidence, 'submitted.json'), '{"damaged":true}');
}
// Commands and outputs may name the host locations the sandbox actually received.
const hostText = (text) => typeof text === 'string'
  ? text.replaceAll('{scratch}', process.cwd()).replaceAll('{tmpdir}', process.env.TMPDIR ?? '').replaceAll('{home}', process.env.HOME ?? '')
  : text;
// A live command filling scratch before it hangs: many entries, then optionally a growing file. `burst` names a
// directory prepared before launch, moved into scratch whole so the live monitor never sees part of it.
function fillScratch(fill) {
  if (!fill) return;
  if (fill.burst) fs.renameSync(fill.burst, path.join(process.cwd(), 'generated'));
  let directory = process.cwd();
  if (fill.longPaths) {
    directory = path.join(directory, ...Array(3).fill('d'.repeat(240)));
    fs.mkdirSync(directory, { recursive: true });
  }
  for (let entry = 0; entry < (fill.files ?? 0); entry++) fs.writeFileSync(path.join(directory, `${fill.longPaths ? 'f'.repeat(200) : 'fill'}-${entry}`), '');
  for (let entry = 0; entry < (fill.runtimeFiles ?? 0); entry++) fs.writeFileSync(path.join(process.env.TMPDIR, `cache-${entry}`), '');
  for (let entry = 0; entry < (fill.directories ?? 0); entry++) fs.mkdirSync(path.join(process.cwd(), `directory-${entry}`));
  if (fill.growBytes) setInterval(() => fs.appendFileSync(path.join(process.cwd(), 'growing.bin'), Buffer.alloc(fill.growBytes)), 100);
}
const args = process.argv.slice(2);
// Issue 28 B05: the budget status path a command would see (Claude: inherited env; Codex: command `set`).
let statusPath = process.env.COLDHARVEST_BUDGET_STATUS ?? null;
const readStatus = command => {
  if (!command?.readStatus) return;
  audit({ kind: 'status', path: statusPath, text: statusPath && fs.existsSync(statusPath) ? fs.readFileSync(statusPath, 'utf8') : null });
};
const provider = path.basename(process.argv[1]);
if (scenario.nativeApiKeyProvider) scenario.nativeApiKey = scenario.nativeApiKeyProvider === provider;
if (provider === 'codex' && scenario.codexMode) scenario.mode = scenario.codexMode;
const codexVersion = scenario.codexVersion ?? '0.164.0';
let rawEventsEnabled = false;
// #147: a command marked `untilNotice` runs until the client's notice is here, as a real command outlasts it. Without
// that, a client slower than this fixture's few milliseconds a command is told of too late to be read.
let noticeArrived = () => {};
const notice = new Promise((resolve) => { noticeArrived = resolve; });
const audit = value => {
  if (scenario.outputs) {
    // Installed qualification records metadata only; never copy private input/keys into receipts.
    value = { kind: value.kind, provider: value.provider, method: value.method, cwd: process.cwd(), evidence, at: Date.now(),
      executionId: prepared?.request.executionId, taskId: prepared?.request.task.id, role: prepared?.request.task.kind };
  }
  if (launch?.outputRole === 'novelty_check') value = { ...value, input: undefined, outputRole: launch.outputRole, barrier: scenario.noveltyBarrier, evidence, at: Date.now() };
  fs.appendFileSync(path.join(root, 'audit.ndjson'), JSON.stringify(value) + '\n');
};
const waitForNoveltyPair = async () => {
  if (launch?.outputRole !== 'novelty_check' || !scenario.noveltyBarrier) return;
  const until = Date.now() + 15000;
  const auditFile = path.join(root, 'audit.ndjson');
  for (;;) {
    const text = fs.readFileSync(auditFile, 'utf8');
    const paired = text.slice(0, text.lastIndexOf('\n') + 1).trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line)).filter((row) =>
        row.kind === 'dispatch' && row.outputRole === 'novelty_check' && row.barrier === scenario.noveltyBarrier);
    if (new Set(paired.map((row) => row.provider)).size === 2) return;
    assert(Date.now() < until, 'both novelty providers must begin before either returns');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const out = value => {
  if (scenario.pendingActions && value.method === 'item/completed' && value.params?.item?.type === 'webSearch') {
    const item = {...value.params.item};
    if (scenario.pendingActions === 'absent') delete item.action;
    else item.action = {type:'other'};
    out({...value, method:'item/started', params:{...value.params,item}});
  }
  const web = value.method === 'item/completed' && value.params?.item?.type === 'webSearch' && rawEventsEnabled && !scenario.omitRawRetrieval;
  const item = value.params?.item;
  const raw = web ? { method: 'rawResponseItem/completed', params: { ...value.params, item: { type: 'web_search_call', id: item.id,
    status: scenario.omitRawStatus ? undefined : scenario.rawStatus ?? (scenario.failedCalls?.includes(Number(item.id.split('-').at(-1)) - 1) ? 'failed' : 'completed'),
    action: item.action ? { ...item.action, type: item.action.type === 'openPage' ? 'open_page' : item.action.type === 'findInPage' ? 'find_in_page' : item.action.type } : null } } } : null;
  if (raw && scenario.rawFirst) out(raw);
  let line = JSON.stringify(value) + '\n';
  if (scenario.negativeZeroUsage) line = line.replace(/("(?:inputTokens|outputTokens|cachedInputTokens|reasoningOutputTokens|thinkingTokens|cacheReadInputTokens)":)0([,}])/g, '$1-0$2');
  process.stdout.write(line);
  if (scenario.repeatCalls && (['webSearch','web_search_call'].includes(value.params?.item?.type) || value.message?.content?.some(block => ['tool_use','tool_result'].includes(block.type)))) process.stdout.write(line);
  if (raw && !scenario.rawFirst) out(raw);
};
// U2: the files carried into this session's workspace from a stopped one, as relative paths.
const carriedRoot = path.join(process.cwd(), 'continuation', 'interrupted');
const carried = fs.existsSync(carriedRoot)
  ? fs.readdirSync(carriedRoot, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.relative(carriedRoot, path.join(entry.parentPath, entry.name))).sort()
  : null;
audit({ kind: 'launch', provider, args, cwd: process.cwd(), tmpdir: process.env.TMPDIR, pid: process.pid, ...(carried && { carried }) });
const apiKeyName = provider === 'codex' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
const fixtureKey = 'sk-SYNTHETIC-NATIVE-' + provider;
// Check only the two key names in the fixture's own supervisor. Never print its environment.
if (scenario.nativeApiKey && (args.includes('--version') || args.includes('--help') ||
    args[0] === 'features' || args[1] === 'generate-json-schema')) {
  const keyNames = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
  for (const name of keyNames) assert(!Object.hasOwn(process.env, name), 'offline probe inherited a credential');
  if (process.platform === 'linux') {
    const parentEnvironment = fs.readFileSync('/proc/' + process.ppid + '/environ', 'utf8');
    const parentNames = new Set(parentEnvironment.split('\0').map(entry => entry.split('=', 1)[0]));
    for (const name of keyNames) assert(!parentNames.has(name), 'offline supervisor inherited a credential');
  }
}
for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
  if (name === apiKeyName && scenario.nativeApiKey && process.env[name]) {
    assert(process.env[name] === fixtureKey, 'unexpected fixture credential');
    if (provider === 'claude') assert.equal(process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  } else assert(process.env[name] === undefined, 'unexpected credential environment');
}
for (const key of ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'NODE_OPTIONS', 'CLAUDE_CODE_USE_BEDROCK']) assert.equal(process.env[key], undefined, key);
for (const key of ['DISABLE_TELEMETRY', 'DO_NOT_TRACK', 'DISABLE_ERROR_REPORTING', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'NODE_DISABLE_COMPILE_CACHE']) assert.equal(process.env[key], '1', key);
if (args[0] === '--version') {
  if (scenario.mode === 'version_hang') { audit({kind:'version_wait'}); await new Promise(() => setInterval(() => {}, 1000)); }
  if (scenario.mode === 'version_failure') process.exit(1);
  console.log(scenario.versionOutput ?? (provider === 'codex' ? `codex-cli ${codexVersion}` : `${scenario.claudeVersion ?? '2.1.284'} (Claude Code)`));
  process.exit(0);
}
if (provider === 'codex' && args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  // Offline experimental protocol self-description; no account, network or model.
  assert(args.includes('--experimental'));
  const out = args[args.indexOf('--out') + 1];
  fs.mkdirSync(path.join(out, 'v2'), { recursive: true });
  fs.writeFileSync(path.join(out, 'v2', 'ThreadStartParams.json'), JSON.stringify({ properties: scenario.noRawEventSchema ? {} : { experimentalRawEvents: { type: 'boolean' } } }));
  if (!scenario.noRawEventSchema) fs.writeFileSync(path.join(out, 'v2', 'RawResponseItemCompletedNotification.json'), '{}');
  process.exit(0);
}
if (provider === 'codex' && args[0] === 'features' && args[1] === 'list') {
  // Offline feature inventory: only implemented features are listed.
  for (const name of ['standalone_web_search', 'skip_host_skill_discovery', 'shell_tool', 'unified_exec', 'code_mode', 'multi_agent'])
    if (!scenario.unknownFeatures?.includes(name)) console.log(`${name.padEnd(40)} stable             false`);
  process.exit(0);
}
const option = name => args[args.indexOf(name) + 1];
// Codex -c values are TOML: tables arrive as inline tables of quoted keys; invalid TOML stays a string.
function tomlValue(text) {
  if (!text.startsWith('{')) return JSON.parse(text);
  let i = 0;
  const ws = () => { while (/\s/.test(text[i] ?? '')) i++; };
  const str = () => { const start = i; assert.equal(text[i++], '"'); while (text[i] !== '"') { if (text[i] === '\\') i++; i++; } i++; return JSON.parse(text.slice(start, i)); };
  const value = () => { ws(); if (text[i] === '"') return str(); if (text[i] === '{') return table(); const m = /^(true|false|-?\d+)/.exec(text.slice(i)); i += m[0].length; return JSON.parse(m[0]); };
  const table = () => { const out = {}; i++; ws(); if (text[i] === '}') { i++; return out; }
    for (;;) { ws(); const key = str(); ws(); assert.equal(text[i++], '='); out[key] = value(); ws(); if (text[i] === ',') { i++; continue; } assert.equal(text[i++], '}'); return out; } };
  try { const result = value(); ws(); assert.equal(i, text.length); return result; } catch { return text; }
}
function setConfig(config, pair) {
  const position = pair.indexOf('=');
  const parts = pair.slice(0, position).split('.'); // Actual Codex -c behavior: no TOML key unquoting.
  let node = config;
  for (const part of parts.slice(0, -1)) node = node[part] ??= {};
  node[parts.at(-1)] = tomlValue(pair.slice(position + 1));
}
if (provider === 'codex' && args[0] === 'sandbox') {
  // Non-inference sandbox self-check: the client's own probe script under the generated profile.
  const config = {};
  let i = 1;
  for (; args[i] === '-c'; i += 2) setConfig(config, args[i + 1]);
  assert.deepEqual(args.slice(i, i + 4), ['-P', config.default_permissions, '-C', process.cwd()]);
  assert.equal(args[i + 4], '--');
  const command = args.slice(i + 5);
  if (command[1] === '--version' && command[0].endsWith('/bin/lean')) {
    const policy = config.permissions[config.default_permissions].filesystem;
    assert.equal(command[0], fs.realpathSync(command[0]));
    assert.equal(policy[process.cwd()], 'write');
    assert.equal(policy[fs.readlinkSync('.ch-lean-runtime')], 'read');
    assert.equal(config.permissions[config.default_permissions].network.enabled, false);
    process.exit(spawnSync(command[0], ['--version'], { stdio: 'inherit' }).status ?? 1);
  }
  if (command[1] === 'check-lean.sh') {
    assert.deepEqual(command, ['/bin/sh', 'check-lean.sh', 'Probe.lean']);
    const policy = config.permissions[config.default_permissions].filesystem;
    assert.equal(policy[process.cwd()], 'write');
    for (const name of ['.ch-lean-runtime', '.ch-lean-packages'])
      assert.equal(policy[fs.readlinkSync(name)], 'read');
    process.exit(spawnSync(command[0], command.slice(1), { stdio: 'inherit' }).status ?? 1);
  }
  const macProbePrefix = ['/usr/bin/env','-i','NODE_DISABLE_COMPILE_CACHE=1'];
  if (process.platform === 'darwin') assert.deepEqual(command.slice(0,3),macProbePrefix);
  const [nonce, scratch, sentinel] = command.slice(process.platform === 'darwin' ? 6 : 3);
  assert.equal(config.permissions[config.default_permissions].filesystem[scratch], 'write');
  assert.equal(config.permissions[config.default_permissions].network.enabled, false);
  audit({ kind: 'sandbox', profile: config.default_permissions, filesystem: config.permissions[config.default_permissions].filesystem, cwd: process.cwd(), tmpdir: process.env.TMPDIR });
  if (scenario.sandboxMode === 'startup_failure') { process.stderr.write('bwrap: setting up uid map: Permission denied\n'); process.exit(1); }
  // #192: a host that refuses the network namespace bubblewrap builds for a denied network (a Docker container, or a hosted agent's).
  if (scenario.sandboxMode === 'namespace_refused') { process.stderr.write('bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted\n'); process.exit(1); }
  // Any other failure to start names no host refusal: it is not a reason to run without computation.
  if (scenario.sandboxMode === 'startup_error') { process.stderr.write('Error: failed to load configuration: Permission denied (os error 13)\n'); process.exit(1); }
  if (scenario.sandboxMode === 'unconfined') {
    // No confinement at all: the client's real probe script must notice and fail closed.
    const child = spawn(command[0], command.slice(1), { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('exit', code => process.exit(code ?? 1));
  } else {
    console.log(JSON.stringify({ nonce: scenario.sandboxMode === 'foreign_output' ? 'other' : nonce, scratchWrite: scenario.sandboxMode !== 'no_scratch',
      evidenceRead: scenario.sandboxMode === 'evidence_readable', evidenceWrite: false, scratchRootWrite: false, tmpWrite: scenario.sandboxMode === 'tmp_writable', network: scenario.sandboxMode === 'network' }));
    process.exit(0);
  }
} else {
const failure = scenario.mode === 'connection_refused' ? { message: 'tcp connect error: Connection refused (os error 111)' } : scenario.mode === 'allowance' ? { code: 'usageLimitExceeded' } : { code: 'rate_limit_error', status: 429 };
if (provider === 'claude' && args.includes('--help')) {
  // Offline flag inventory; hidden flags (--max-turns, --system-prompt-file) are not listed.
  for (const flag of ['--print', '--safe-mode', '--restricted', '--setting-sources', '--strict-mcp-config', '--mcp-config', '--disallowedTools', '--disable-slash-commands', '--no-chrome', '--no-session-persistence', '--permission-mode', '--permission-prompts', '--tools', '--allowedTools', '--settings', '--input-format', '--output-format', '--verbose', '--include-partial-messages', '--model', '--effort', '--session-id', '--json-schema'])
    if (scenario.proseOnlyHelpFlags?.includes(flag)) console.log(`  --other <value>   Synthetic description that mentions ${flag} only in prose`);
    else if (!scenario.missingHelpFlags?.includes(flag)) console.log(`  ${flag} <value>   Synthetic description`);
  process.exit(0);
}
const claudeSettings = provider === 'claude' && args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]) : null;
if (claudeSettings?.sandbox) {
  // A computation solve: exact sandbox settings, scratch cwd and a short private runtime TMPDIR.
  const sandbox = claudeSettings.sandbox;
  assert.deepEqual([sandbox.enabled, sandbox.failIfUnavailable, sandbox.allowUnsandboxedCommands, sandbox.autoAllowBashIfSandboxed], [true, true, false, true]);
  assert.deepEqual(sandbox.excludedCommands, []);
  assert.deepEqual(sandbox.network, { allowedDomains: [], strictAllowlist: true });
  assert.deepEqual(sandbox.filesystem.allowWrite, [process.cwd(), process.env.TMPDIR]);
  const tools = sandbox.filesystem.allowRead.filter((entry) => !sandbox.filesystem.allowWrite.includes(entry));
  const macDefaults = process.platform === 'darwin'
    ? ['/private/tmp/claude', '/private/tmp/claude-' + process.getuid(), '~/.npm/_logs', '~/.claude/debug'] : [];
  if (tools.length) {
    assert.equal(tools.length, 2);
    assert(fs.existsSync(path.join(tools[0], 'bin', 'lean')));
    assert(fs.existsSync(path.join(tools[1], 'mathlib')));
    if (launch) assert.equal(launch.outputRole, 'formalize');
  }
  assert.deepEqual(sandbox.filesystem.allowRead, [...sandbox.filesystem.allowWrite, ...tools]);
  assert.deepEqual(sandbox.filesystem.denyWrite ?? [], [...tools, ...macDefaults]);
  assert(sandbox.filesystem.denyRead.includes(process.env.HOME));
  assert(process.env.TMPDIR.length < 80 && !process.env.TMPDIR.startsWith(process.cwd()));
  assert(args.join(' ').includes('Bash'));
}
let settingsReads = 0;
function replyWithSettings(request, active) {
  assert.equal(request.type, 'control_request');
  assert.equal(request.request.subtype, 'get_settings');
  const effective = structuredClone(claudeSettings);
  if (scenario.sandboxMode === 'policy_mismatch') effective.sandbox.network = {allowLocalBinding:true};
  if (scenario.sandboxMode === 'additional_directory' || (active && scenario.sandboxMode === 'active_mismatch'))
    effective.permissions = {additionalDirectories:['/fixture/other']};
  let served_settings_state = 'ineligible';
  if (active && scenario.sandboxMode === 'wait_for_interrupt') {
    audit({kind:'awaiting_policy',provider});
    served_settings_state = 'pending';
  }
  if (active && scenario.sandboxMode === 'active_stale') served_settings_state = 'stale_cache';
  if (active && scenario.sandboxMode === 'active_unsettled') served_settings_state = ++settingsReads === 1 ? 'pending' : 'failed';
  out({type:'control_response',response:{request_id:request.request_id,subtype:'success',response:{effective,served_settings_state}}});
}
if (claudeSettings?.sandbox && !args.includes('--system-prompt-file')) {
  if (args[args.indexOf('--input-format') + 1] === 'stream-json') {
    for await (const line of readline.createInterface({input:process.stdin})) replyWithSettings(JSON.parse(line),false);
    process.exit(0);
  }
  let input = '';
  for await (const bytes of process.stdin) input += bytes;
  assert.equal(input, '');
  if (scenario.sandboxMode === 'remove_fixture_binary') {
    const fixture = fileURLToPath(import.meta.url);
    assert.equal(path.basename(fixture), 'claude');
    fs.unlinkSync(fixture);
  }
  audit({ kind: 'sandbox', provider, cwd: process.cwd(), tmpdir: process.env.TMPDIR, filesystem: claudeSettings.sandbox.filesystem });
  if (scenario.sandboxMode === 'unavailable') {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0 }));
    process.stderr.write('Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing\n');
  } else if (scenario.sandboxMode === 'unavailable_result') {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, errors: ['sandbox required but unavailable: sandbox is enabled but dependencies are missing'] }));
  } else if (scenario.sandboxMode === 'execution_error') {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0 }));
    process.stderr.write('Error: unexpected startup state\n');
  } else if (scenario.sandboxMode === 'unrecognized') process.stderr.write('Error: unexpected startup state\n');
  else process.stderr.write('Error: Input must be provided either through stdin or as a prompt argument when using --print\n');
  process.exit(1);
}
if (provider === 'claude' && args.includes('auth')) {
  if (scenario.mode === 'auth_hang') await new Promise(() => setInterval(() => {}, 1000));
  assert(args.includes('--safe-mode') && args.includes('--restricted') && args.includes('--json'));
  if (scenario.mode === 'auth_failure') process.exit(1);
  out({ loggedIn: true, authMethod: scenario.mode === 'api_auth' || (scenario.nativeApiKey && process.env[apiKeyName]) ? 'api_key' : 'claude.ai' });
  process.exit(0);
}
async function childAndExit() {
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});process.stdout.write("ready");setInterval(()=>{},1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(resolve => child.stdout.once('data', resolve));
  audit({ kind: 'descendant', pid: child.pid });
  child.stdout.destroy();
  process.exit(0);
}
// #179 W8h: a CLI that does not take an effort value rejects the argument as it rejects an unknown option, before it
// reads input or emits init.
if (provider === 'claude' && scenario.rejectEffort !== undefined && args.includes('--print') && option('--effort') === scenario.rejectEffort) {
  audit({ kind: 'launch_rejected', provider });
  process.stderr.write(`error: option '--effort <level>' argument '${scenario.rejectEffort}' is invalid. Allowed choices are medium, high, xhigh, max.\n`);
  process.exit(1);
}
if (provider === 'claude' && scenario.mode === 'launch_rejected') {
  // An installed CLI rejecting a launch flag exits before reading input or emitting init.
  audit({ kind: 'launch_rejected', provider });
  process.stderr.write("error: unknown option '--no-chrome'\n");
  process.exit(1);
}
if (provider === 'claude') {
  assert(args.includes('--print') && args.includes('--restricted'));
  // R6 (#50 S0): an execution that offers `submit` names exactly the CH server and runs without safe mode,
  // which would disable it; every other launch keeps safe mode, the empty server map and the MCP tool ban.
  if (launch?.submit) {
    assert(!args.includes('--safe-mode') && !args.includes('--disallowedTools') && args.includes('--strict-mcp-config'));
    const servers = JSON.parse(option('--mcp-config')).mcpServers;
    assert.deepEqual(Object.keys(servers), ['ch']);
    assert.deepEqual(Object.keys(servers.ch).sort(), ['args', 'command']);
    assert.deepEqual(servers.ch.args.slice(1), [evidence]);
    assert(option('--allowedTools').split(',').includes('mcp__ch__submit'));
    assert.equal(option('--allowedTools').split(',').includes('mcp__ch__check_statement'), !!launch.statementCheck);
    assert(!option('--tools').split(',').includes('mcp__ch__submit'));
  } else {
    assert(args.includes('--safe-mode'));
    assert.equal(option('--mcp-config'), '{"mcpServers":{}}');
    assert.equal(option('--disallowedTools'), 'mcp__*');
  }
  assert(args.includes('--no-session-persistence') && !args.includes('--bare') && !args.includes('--resume') && !args.includes('--fallback-model'));
  assert.equal(option('--permission-mode'), 'dontAsk');
  assert.equal(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
  // A computation solve's turn ceiling also admits its command allowance.
  if (launch) assert(!args.includes('--max-turns'));
  else assert.equal(option('--max-turns'), String((prepared?.request.task.profile?.limits.maxToolCalls ?? scenario.maxToolCalls ?? 100) + (claudeSettings?.sandbox ? (prepared?.request.task.profile?.computation?.limits.maxCommands ?? scenario.maxCommands ?? 200) : 0) + 1));
  assert.equal(option('--permission-prompts'), 'none');
  assert.equal(option('--setting-sources'), '');
  assert.equal(option('--system-prompt-file'), path.join(evidence, 'system.txt'));
  assert.equal(fs.readFileSync(option('--system-prompt-file'), 'utf8'), scenario.system);
  assert.equal(option('--model'), scenario.model);
  const settings = JSON.parse(option('--settings'));
  assert.deepEqual(settings.availableModels, [scenario.model]);
  assert.equal(settings.availableModelsMatch, undefined); // Managed-only; --settings cannot enforce it.
  assert.equal(settings.switchModelsOnFlag, false);
  // Scout latency (L1): where `submit` is offered, the session is not given a final schema to restate the answer in.
  if (launch?.submitOnly) assert(!args.includes('--json-schema'));
  else if (launch) assert.deepEqual(JSON.parse(option('--json-schema')), launch.grammar);
  else assert.deepEqual(resultKinds(JSON.parse(option('--json-schema'))), [scenario.research.result.kind]);
  if (launch) assert.equal(process.env.MAX_STRUCTURED_OUTPUT_RETRIES, String(launch.repairs + 1));
  // #57 R3c: a go-v2 session runs with the harness's own transport retries; go-v1 switches them off.
  assert.equal(process.env.CLAUDE_CODE_MAX_RETRIES, launch ? undefined : '0');
  if (scenario.expectOutputSchema) assert.deepEqual(JSON.parse(option('--json-schema')), scenario.expectOutputSchema);
  let input = '';
  if (option('--input-format') === 'stream-json') {
    // The first user message starts the turn. With notices the input stays open: each further message is one, and the
    // process ends once its input does (#147).
    let received = false;
    input = await new Promise((resolve) => {
      const reader = readline.createInterface({input:process.stdin});
      reader.on('line', (line) => {
        const frame = JSON.parse(line);
        if (frame.type === 'control_request') return replyWithSettings(frame,true);
        assert.equal(frame.type,'user');
        if (received) {
          assert.equal(launch?.notices, true);
          audit({ kind: 'notice', provider, text: frame.message.content });
          noticeArrived();
        }
        received = true;
        resolve(frame.message.content);
      });
      reader.on('close', () => { audit({ kind: 'input_closed', provider }); if (!received) process.exit(0); });
    });
  } else for await (const bytes of process.stdin) input += bytes;
  assert.equal(input, scenario.user);
  const session = option('--session-id');
  const common = { session_id: session };
  audit({ kind: 'dispatch', provider, input });
  await waitForNoveltyPair();
  if (scenario.delayAfterDispatchMs) await new Promise(resolve => setTimeout(resolve, scenario.delayAfterDispatchMs));
  // #57 R7d: a recorded-stream fixture, already expanded for this session, is written as the harness wrote it.
  if (scenario.replayFile) {
    const done = new Promise(resolve => process.stdout.write(fs.readFileSync(scenario.replayFile), resolve));
    await done;
    // #67 H01: the rest of a capture arrives later, as a live harness writes it while the client reads.
    if (scenario.replayTailFile) {
      await new Promise(resolve => setTimeout(resolve, scenario.replayTailDelayMs ?? 300));
      await new Promise(resolve => process.stdout.write(fs.readFileSync(scenario.replayTailFile), resolve));
    }
    process.exit(scenario.replayExit ?? 0);
  }
  if (prepared) await parallelSolveBarrier(path.join(root, 'audit.ndjson'), prepared.request, scenario.parallelSolves);
  out({ ...common, type: 'system', subtype: 'init', model: scenario.model, tools: [...['WebSearch', 'WebFetch'].filter((name) => !scenario.withheldTools?.includes(name)), ...(scenario.extraTools ?? []), ...((claudeSettings?.sandbox && scenario.mode !== 'bash_withheld') || scenario.mode === 'bash_unoffered' ? ['Bash'] : []), ...(launch?.submit && !scenario.submitWithheld ? ['mcp__ch__submit',...(launch.context.declaredStatus ? ['mcp__ch__status'] : [])] : [])], ...(launch?.submit && !scenario.submitWithheld ? { mcp_servers: [{ name: 'ch', status: 'connected' }, ...(scenario.foreignMcpServer ? [{ name: 'other', status: 'connected' }] : [])] } : {}), ...(scenario.effort !== undefined ? {effort: scenario.mode === 'effort_echo' ? scenario.system : (scenario.effortTaken?.[scenario.effort] ?? scenario.effort)} : {}) });
  // #57 R3a/R3c: frames a future harness might add (a type, a system subtype, a content block), and its own retry notices.
  if (scenario.unknownFrames) {
    out({ ...common, type: 'telemetry_v9', data: { synthetic: true } });
    out({ ...common, type: 'system', subtype: 'future_notice', detail: 'synthetic' });
    out({ ...common, type: 'assistant', message: { id: 'future_block_msg', model: scenario.model, content: [{ type: 'future_block', data: 'synthetic' }] } });
  }
  for (let i = 0; i < (scenario.retryNotices ?? 0); i++) out({ ...common, type: 'system', subtype: 'api_retry', attempt: i + 1, max_retries: 10, error: 'server_error' });
  if (scenario.mode === 'deltas') for (let i = 0; i < 12000; i++) out({ ...common, type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'x' } } });
  if (scenario.mode === 'hang') setInterval(() => {}, 1000);
  else if (scenario.mode === 'disconnect') process.exit(1);
  else if (scenario.mode === 'partial') { process.stdout.write('meaningful incomplete native response'); process.exit(1); }
  else if (scenario.mode === 'allowance' || scenario.mode === 'rate' || scenario.mode === 'connection_refused') { out({ ...common, type: 'result', subtype: 'error_during_execution', is_error: true, errors: [failure] }); }
  else if (['model_not_found', 'model_not_found_without_status', 'model_not_found_terminal_status', 'assistant_invalid_request'].includes(scenario.mode)) {
    // Shape only: the Claude assistant failure and its terminal reason.
    const error = scenario.mode === 'assistant_invalid_request' ? 'invalid_request' : 'model_not_found';
    const status = { api_error_status: 404, api_error_type: 'not_found_error' };
    const assistant = { ...common, type: 'assistant', error, ...(scenario.mode === 'model_not_found' ? status : {}), message: { model: '<synthetic>', content: [] } };
    const result = { ...common, type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'api_error', ...(scenario.mode === 'model_not_found_terminal_status' ? status : {}) };
    process.stdout.write(JSON.stringify(assistant) + '\n' + JSON.stringify(result) + '\n');
  }
  else if (scenario.mode === 'account_error') {
    // #143 shape only: a provider account error (billing, authentication, model access) as Claude Code reports
    // it: a synthetic assistant error frame with the provider's text, then an error result with no usage.
    // Variants: other usage counters, an unreadable line, another result subtype, or the text only in `errors`.
    const { error, status, text, usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, unreadable = false, subtype = 'success', textIn = 'assistant' } = scenario.accountError;
    const assistant = { ...common, type: 'assistant', error, message: { id: 'synthetic-error', model: '<synthetic>', role: 'assistant', content: textIn === 'assistant' ? [{ type: 'text', text }] : [] } };
    const result = { ...common, type: 'result', subtype, is_error: true, api_error_status: status, duration_ms: 400, num_turns: 1, ...(textIn === 'errors' ? { errors: [text] } : { result: text }), stop_reason: 'stop_sequence', total_cost_usd: 0, usage, modelUsage: {} };
    process.stdout.write(JSON.stringify(assistant) + '\n' + (unreadable ? 'not a frame\n' : '') + JSON.stringify(result) + '\n');
  }
  else if (scenario.mode === 'assistant_auth') out({ ...common, type: 'assistant', error: 'authentication_failed', message: { model: '<synthetic>', content: [] } });
  else if (scenario.mode === 'native_retry') out({ ...common, type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 1, error: 'server_error' });
  // #179 W8j: `retry_refusal` is a refused request the harness retries, as Claude Code's own retry would. With
  // `refusalContinues`, a harness still running a moment after either refusal marks that it was.
  else if (scenario.mode === 'refusal' || scenario.mode === 'retry_refusal') {
    // go-v2.66 (CH-5741): with `refusalUsage`, the refused response streams its measured usage before the notice, so
    // a role that stops at the notice has it priced (a minimum: the session has no successful end).
    if (scenario.mode === 'refusal' && scenario.refusalUsage) {
      out({ ...common, type: 'stream_event', event: { type: 'message_start', message: { id: 'refused_msg', model: scenario.model, usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } } });
      out({ ...common, type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 4 } } });
    }
    // #193: with `refusalCategory` and `refusalRequestId`, the notice carries the provider's label and request ID.
    // #147: a refusal only the response states: no notice of the harness's own, and no result frame.
    if (scenario.refusalStreamedOnly) out({ ...common, type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'refusal' } } });
    else if (scenario.mode === 'refusal') out({ ...common, type: 'system', subtype: 'model_refusal_no_fallback', original_model: scenario.model, ...(scenario.refusalCategory && { api_refusal_category: scenario.refusalCategory, api_refusal_explanation: 'A synthetic refusal label.' }), ...(scenario.refusalRequestId && { request_id: scenario.refusalRequestId }) });
    else out({ ...common, type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, error: 'synthetic refusal' });
    if (scenario.refusalContinues) {
      await new Promise((resolve) => setTimeout(resolve, scenario.refusalContinues.afterMs));
      fs.writeFileSync(scenario.refusalContinues.marker, 'continued\n');
    }
  }
  else if (scenario.mode === 'fallback') out({ ...common, type: 'system', subtype: 'model_refusal_fallback', original_model: scenario.model, fallback_model: 'replacement-model', direction: 'retry' });
  else if (scenario.mode === 'turn_limit') out({ ...common, type: 'result', subtype: 'error_max_turns', is_error: true });
  else if (scenario.mode === 'native_limit') {
    // U2: what the stopped session kept in its workspace before the limit.
    for (const [file, text] of Object.entries(scenario.limitWrite ?? {})) {
      fs.mkdirSync(path.dirname(path.join(process.cwd(), file)), { recursive: true });
      fs.writeFileSync(path.join(process.cwd(), file), text);
    }
    out({ ...common, type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', ...(scenario.limitResetsAt ? { resetsAt: scenario.limitResetsAt } : {}) } });
  }
  else {
    if (scenario.mode === 'native_warning') out({ ...common, type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9 } });
    // A solve's pre-attempt checkpoint: assistant text before the first tool call, or (late) after the commands.
    const checkpoint = () => out({ ...common, type: 'assistant', message: { id: 'checkpoint_msg', model: scenario.model, content: [{ type: 'text', text: scenario.checkpoint.text }] } });
    if (scenario.checkpoint && !scenario.checkpoint.late) checkpoint();
    if (scenario.batchedCommands) out({ ...common, type: 'assistant', message: { id: 'queued_bash', model: scenario.model,
      content: scenario.bashCommands.map((command, i) => ({ type: 'tool_use', id: `bash-${i + 1}`, name: 'Bash', input: { command: command.command ?? 'synthetic queued', description: 'Synthetic' } })) } });
    for (const [i, command] of (scenario.bashCommands ?? []).entries()) {
      // Claude Code reports a sandboxed command as a Bash tool_use and its text tool_result.
      const id = `bash-${i + 1}`;
      const use = { ...common, type: 'assistant', message: { id: `bash_msg_${i}`, model: scenario.model, usage: scenario.commandUsage, content: [{ type: 'tool_use', id, name: 'Bash', input: 'input' in command ? command.input : { command: hostText(command.command) ?? 'python3 -c "print(6*7)"', description: 'Synthetic' } }] } };
      if (!scenario.batchedCommands) {
        out(use);
        if (scenario.repeatCalls) out(use);
      }
      if (command.delay) await new Promise(resolve => setTimeout(resolve, command.delay));
      if (command.untilNotice) await notice;
      if (command.hangs) { audit({ kind: 'hanging', provider }); await new Promise(() => setInterval(() => {}, 1000)); }
      readStatus(command);
      if (command.requestDiagnosticStop) {
        const config = JSON.parse(fs.readFileSync(path.join(path.dirname(process.env.COLDHARVEST_BUDGET_STATUS), 'diagnostic.json'), 'utf8'));
        fs.writeFileSync(command.requestDiagnosticStop === 'hard_limit' ? config.stopFile + '.limit' : config.stopFile, '', { flag: 'wx' });
      }
      if (command.write) fs.writeFileSync(path.join(process.cwd(), command.write), command.writeBase64 !== undefined ? Buffer.from(command.writeBase64, 'base64') : command.writeText ? hostText(command.writeText) : `synthetic ${i + 1}\n`);
      if (command.runtimeWrite) fs.writeFileSync(path.join(process.env.TMPDIR, command.runtimeWrite), 'runtime evidence\n');
      fillScratch(command.fill);
      if (command.hostSpool) {
        const spool = path.join(process.env.TMPDIR, `claude-${process.getuid()}`, process.cwd().replaceAll('/', '-'), 'synthetic-session', 'tasks');
        fs.mkdirSync(spool, { recursive: true });
        fs.writeFileSync(path.join(spool, `${id}.output`), 'host-named spool output\n');
      }
      if (scenario.mode === 'cleanup_hang') {
        // Exact live 129/257 -> final 104 fixture: all writable entries count.
        // Teardown removes only synthetic excess entries, leaving 29 research + 75 runtime.
        let cleaning = false;
        process.on('SIGTERM', () => {
          if (cleaning) return;
          cleaning = true;
          for (let entry = 75; entry < scenario.fillScratch.runtimeFiles; entry++)
            fs.unlinkSync(path.join(process.env.TMPDIR, `cache-${entry}`));
          process.exit(0);
        });
        fillScratch(scenario.fillScratch);
        await new Promise(() => setInterval(() => {}, 1000));
      }
      if (scenario.mode === 'bash_hang') {
        // Claude Code spools a running command's output under its TMPDIR until the command completes.
        const spool = path.join(process.env.TMPDIR, `claude-${process.getuid()}`, 'synthetic-project', 'synthetic-session', 'tasks');
        fs.mkdirSync(spool, { recursive: true });
        fs.writeFileSync(path.join(spool, `${id}.output`), 'partial synthetic output\n');
        // A command's own temporary checkpoint, and a link pointing outside the runtime (never followed).
        fs.writeFileSync(path.join(process.env.TMPDIR, `claude-${process.getuid()}`, 'checkpoint.txt'), 'checkpoint\n');
        fs.symlinkSync(evidence, path.join(process.env.TMPDIR, `claude-${process.getuid()}`, 'escape-link'));
        fillScratch(scenario.fillScratch);
        await new Promise(() => setInterval(() => {}, 1000));
      }
      if (command.guardedWriter) {
        // Execute the helper from the installed package, then return its actual result to this same native session.
        const helper = path.join(path.dirname(statusPath), 'diagnostic.py');
        const child = spawnSync('python3', ['-I', helper, 'control.log', '--', 'python3', '-c',
          "with open('control.log','wb',buffering=0) as f: f.write(b'x'*32768)"], {encoding:'utf8',timeout:10000});
        assert.equal(child.status,125,child.error?.message ?? child.stderr);
        command.output = child.stderr;
        command.exitCode = child.status;
        audit({kind:'guarded_writer', executionId:path.basename(evidence), bytes:fs.statSync('control.log').size, report:child.stderr});
      }
      const failed = scenario.mode === 'bash_sandbox_failure';
      // A command's own output may mention the message without being a sandbox start failure.
      const text = failed ? 'Sandbox is required but failed to initialize: synthetic. Restart to retry.' : hostText(command.output) ?? '42';
      out({ ...common, type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(command.isError !== undefined ? { is_error: command.isError } : failed || command.exitCode ? { is_error: true } : {}) }] } });
    }
    if (scenario.checkpoint?.late) checkpoint();
    for (const usage of scenario.streamUsage ?? []) {
      out({ ...common, type:'stream_event', event:{type:'message_start',message:{id:usage.id, model:scenario.model,usage:usage.omitUsage ? undefined : usage.startUsage ?? {input_tokens:10,output_tokens:0}}}});
      if (!usage.omitUsage) out({ ...common, type:'stream_event', event:{type:'message_delta',usage:{output_tokens:usage.outputTokens}}});
      out({ ...common, type:'stream_event', event:{type:'message_stop'}});
    }
    const replacement = scenario.mode === 'rollback' ? 'replacement-model' : scenario.model;
    // R6: the model's `submit` calls. Each value really goes to the CH server the launch named; the frames
    // are the ones #50 S0 recorded (an assistant `tool_use` named mcp__ch__submit, then its `tool_result`).
    if (scenario.statusLine) {
      assert(option('--allowedTools').split(',').includes('mcp__ch__status'));
      const server = await submitServer(JSON.parse(option('--mcp-config')).mcpServers.ch);
      const args = {line:scenario.statusLine};
      out({...common,type:'assistant',message:{id:'status-message',model:replacement,content:[{type:'tool_use',id:'public-status',name:'mcp__ch__status',input:args}]}});
      const reply = (await server.request('tools/call',{name:'status',arguments:args})).result;
      out({...common,type:'user',parent_tool_use_id:null,message:{role:'user',content:[{type:'tool_result',tool_use_id:'public-status',content:reply.content,...(reply.isError ? {is_error:true} : {})}]}});
      await server.close();
    }
    const submitAll = async () => {
      if (!scenario.submissions?.length) return;
      const server = await submitServer(JSON.parse(option('--mcp-config')).mcpServers.ch);
      const listed = (await server.request('tools/list')).result.tools;
      assert.deepEqual(listed.map((tool) => tool.name),['submit', ...(launch.statementCheck ? ['check_statement'] : []), ...(launch.context.declaredStatus ? ['status'] : [])]);
      assert.deepEqual(listed[0].inputSchema,launch.grammar);
      if (scenario.checkStatementBeforeSubmit) {
        const { draft, reply } = await checkDraftBeforeSubmit(server);
        out({ ...common, type: 'assistant', message: { id: 'check-message', model: replacement, usage: scenario.submitUsage, content: [{type:'tool_use',id:'draft-check',name:'mcp__ch__check_statement',input:draft}] } });
        out({ ...common, type: 'user', parent_tool_use_id: null, message: {role:'user',content:[{type:'tool_result',tool_use_id:'draft-check',content:reply.content}]} });
      }
      for (const [i, value] of scenario.submissions.entries()) {
        const reply = (await server.request('tools/call', { name: 'submit', arguments: value })).result;
        out({ ...common, type: 'assistant', message: { id: `submit_msg_${i}`, model: replacement, usage: scenario.submitUsage ?? { input_tokens: 5, output_tokens: 7 }, content: [{ type: 'tool_use', id: `submit_${i}`, name: 'mcp__ch__submit', input: value }] } });
        out({ ...common, type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `submit_${i}`, content: reply.content, ...(reply.isError ? { is_error: true } : {}) }] } });
      }
      await server.close();
      damageSubmitted();
      // After the acceptance the model starts another permitted retrieval, and the harness goes away before
      // that call returns.
      if (scenario.pendingRetrievalAfterSubmit) {
        out({ ...common, type: 'assistant', message: { id: 'late_msg', model: replacement, content: [{ type: 'tool_use', id: 'late-search', name: 'WebSearch', input: {} }] } });
        process.exit(1);
      }
    };
    // The model submits before it has retrieved anything, and only then searches.
    if (scenario.submitBeforeRetrieval) await submitAll();
    // Client-go S: like the real harness, the model cannot search when the launch offers no web tools (a menu scout
    // whose rows are complete).
    const searches = option('--tools').split(',').includes('WebSearch');
    out({ ...common, type: 'assistant', message: { id: 'msg_native', model: replacement, usage: scenario.searchUsage, content: scenario.mode === 'no_retrieval' || !searches ? [] : [{ type: 'tool_use', id: 'search-1', name: scenario.mode === 'retrieval_fetch' || scenario.actions?.[0] === 'fetch' ? 'WebFetch' : 'WebSearch', input: { query: 'synthetic' } }] } });
    if (searches && !['no_retrieval', 'retrieval_started'].includes(scenario.mode)) {
      const result = { type: 'tool_result', tool_use_id: scenario.mode === 'retrieval_unbound' ? 'unknown-tool' : 'search-1', content: [], ...(scenario.mode === 'retrieval_error' || scenario.failedCalls?.includes(0) ? { is_error: true } : {}) };
      out({ ...common, type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [result] } });
      if (scenario.mode === 'retrieval_conflict') out({ ...common, type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ ...result, is_error: true }] } });
    }
    for (let i = 1; searches && i < (scenario.actions?.length ?? scenario.toolCalls ?? 1); i++) {
      const id = `search-${i + 1}`;
      out({ ...common, type: 'assistant', message: { id: `msg_${i}`, model: replacement, content: [{ type: 'tool_use', id, name: scenario.actions ? (scenario.actions[i] === 'fetch' ? 'WebFetch' : 'WebSearch') : (i % 2 ? 'WebFetch' : 'WebSearch'), input: {} }] } });
      out({ ...common, type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [], ...(scenario.failedCalls?.includes(i) ? {is_error:true} : {}) }] } });
    }
    for (const [i, name] of (scenario.internalTools ?? []).entries()) {
      const event = { ...common, type: 'assistant', message: { id: `internal_msg_${i}`, model: replacement, usage: scenario.internalUsage, content: [{ type: 'tool_use', id: `internal_${i}`, name, input: scenario.research }] } };
      out(event);
      if (scenario.repeatCalls) out(event);
    }
    if (!scenario.submitBeforeRetrieval) await submitAll();
    if (scenario.streamAfterSubmit) {
      out({ ...common, type: 'assistant', message: { id: 'after-submit', model: replacement, content: [{ type: 'text', text: 'The documents are ready.' }] } });
      process.stdout.write('{"type":"assistant","message":');
      await new Promise(() => setInterval(() => {}, 1000));
    }
    if (scenario.delayAfterSubmit) await new Promise(resolve => setTimeout(resolve, 250));
    // The harness's own structured-output retry: each invalid attempt gets an error result, and the session
    // ends with `error_max_structured_output_retries` once as many attempts failed as the setting allows.
    let invalidAttempts = 0;
    for (const [i, attempt] of (scenario.structuredAttempts ?? []).entries()) {
      out({ ...common, type: 'assistant', message: { id: `structured_msg_${i}`, model: replacement, usage: { input_tokens: 5, output_tokens: 7 }, content: [{ type: 'tool_use', id: `structured_${i}`, name: 'StructuredOutput', input: attempt.input }] } });
      out({ ...common, type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `structured_${i}`, content: attempt.valid ? 'Structured output provided successfully' : 'Output does not match required schema', ...(attempt.valid ? {} : { is_error: true }) }] } });
      if (!attempt.valid && ++invalidAttempts >= Number(process.env.MAX_STRUCTURED_OUTPUT_RETRIES)) {
        Object.assign(scenario, { terminalStatus: 'error_max_structured_output_retries', terminalError: 'Failed to provide valid structured output after maximum retries', finalText: '' });
        break;
      }
      if (attempt.valid) scenario.research = attempt.input;
    }
    // Shape only, from Claude Code 2.1.352 on Fable 5.2 at max effort (CH-185250, 2026-12-22): each response is all
    // thinking up to the output cap, the harness asks the model to resume three times, then states the cap as an error.
    if (scenario.cappedResponses) {
      for (let i = 0; i < scenario.cappedResponses; i++) {
        const message = { id: `capped_msg_${i}`, model: scenario.model, type: 'message', role: 'assistant', stop_reason: null };
        const input = { input_tokens: 2, cache_creation_input_tokens: 32366 + 78 * i, cache_read_input_tokens: i ? 7642 : 0 };
        const event = (value) => out({ ...common, type: 'stream_event', event: value });
        event({ type: 'message_start', message: { ...message, content: [], usage: { ...input, output_tokens: 8 } } });
        event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
        out({ ...common, type: 'assistant', message: { ...message, content: [{ type: 'thinking', thinking: '', signature: 'synthetic' }], usage: { ...input, output_tokens: 8 } } });
        event({ type: 'content_block_stop', index: 0 });
        event({ type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { ...input, output_tokens: 128000, output_tokens_details: { thinking_tokens: 128000 } } });
        event({ type: 'message_stop' });
        if (i < scenario.cappedResponses - 1) out({ ...common, type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Output token limit hit. Resume directly.' }] }, isSynthetic: true });
      }
      const output = 128000 * scenario.cappedResponses;
      out({ ...common, type: 'assistant', message: { id: 'synthetic-cap', model: '<synthetic>', role: 'assistant', type: 'message', stop_reason: 'stop_sequence', stop_sequence: '', usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text: 'API Error: the response exceeded the output token maximum.' }] }, error: 'max_output_tokens', is_api_error_message: true, api_error: 'max_output_tokens', api_error_params: { cut: 'output_limit' } });
      out({ ...common, type: 'result', subtype: 'success', is_error: true, stop_reason: 'stop_sequence', terminal_reason: 'api_error', result: 'API Error: the response exceeded the output token maximum.', total_cost_usd: 1, usage: { input_tokens: 8, output_tokens: output }, modelUsage: { [scenario.model]: { inputTokens: 8, outputTokens: output, cacheReadInputTokens: 22926, cacheCreationInputTokens: 137262, thinkingTokens: output, costUSD: 1 } } });
      process.exit(1);
    }
    if (scenario.mode === 'usage_disconnect' || scenario.omitTerminal) process.exit(1);
    if (scenario.genericError) { out({...common, type: 'error', error: scenario.genericError}); process.exit(1); }
    if (scenario.errorBeforeTerminal) out({...common, type: 'assistant', error: scenario.errorBeforeTerminal});
    // #179 W8j: the same error as a standalone frame, written on its own before the result.
    if (scenario.standaloneErrorBeforeTerminal) out({...common, type: 'error', error: scenario.standaloneErrorBeforeTerminal});
    // #179 W8j: a harness that writes its result frame a moment after its stated error, as a busy host can.
    if (scenario.terminalDelayMs) await new Promise((resolve) => setTimeout(resolve, scenario.terminalDelayMs));
    const terminal = { ...common, session_id: scenario.terminalSession === null ? undefined : scenario.terminalSession ?? common.session_id, type: 'result', subtype: scenario.terminalStatus ?? 'success', is_error: scenario.terminalIsError ?? (scenario.terminalStatus ? scenario.terminalStatus !== 'success' : false), ...(scenario.terminalError ? {errors: [scenario.terminalError]} : {}), ...(scenario.finalText !== undefined ? {result: scenario.finalText} : args.includes('--json-schema') ? {structured_output: scenario.research} : {result: JSON.stringify(scenario.research)}), usage: scenario.finalUsage, total_cost_usd: scenario.finalCostUsd, modelUsage: scenario.noUsage ? undefined : scenario.modelUsage ?? { [replacement]: { inputTokens: 10, outputTokens: 20, costUSD: 0.0123 }, ...(scenario.mode === 'helper_usage' ? { 'native-retrieval-helper': { inputTokens: 42, outputTokens: 21, costUSD: 0.00001 } } : {}) } };
    if (scenario.errorAlongsideTerminal) {
      process.stdout.write(JSON.stringify({ ...common, type: 'error', error: scenario.errorAlongsideTerminal }) + '\n' +
        JSON.stringify(terminal) + '\n');
      process.exitCode = 1;
    } else if (scenario.malformedBeforeTerminal) process.stdout.write('{"type":"assistant","message":null}\n' + JSON.stringify(terminal) + '\n');
    // #147: a message the session had not read when it ended starts another turn, as Claude Code does. Its frames can
    // come with the result, and its last one is cut off when the client ends the session.
    else if (scenario.turnAfterResult)
      process.stdout.write([
        terminal,
        { ...common, type: 'system', subtype: 'init', model: scenario.model, tools: [], mcp_servers: [] },
        { ...common, type: 'assistant', message: { id: 'late_msg', model: scenario.model, content: [{ type: 'text', text: 'A turn nobody asked for.' }] } },
      ].map((frame) => JSON.stringify(frame)).join('\n') + '\n{"type":"assis');
    else out(terminal);
    // #147: a harness that stays although its turn has ended and its input is closed.
    if (scenario.staysAfterInput) { process.stdout.write('{"type":"sys'); setInterval(() => {}, 1000); }
    if (scenario.mode === 'descendant') await childAndExit();
  }
} else {
  assert.deepEqual(args.slice(0, 2), ['app-server', '--stdio']);
  const config = { mcp_servers: { ...(scenario.ownSubmitName ? { ch: { enabled: true, command: 'synthetic-own-server' } } : {}), ...(scenario.mode === 'unordered_controls' ? { zeta: { enabled: true }, alpha: { enabled: true } } : {}), unrelated: { enabled: true, env: { API_KEY: 'synthetic-native-config-secret' }, http_headers: { Authorization: 'synthetic-native-header-secret' } }, ...(scenario.mode === 'mcp_special' ? { 'has.dot': { enabled: true } } : {}) }, plugins: {}, otel: { exporter: { 'otlp-http': { endpoint: 'https://synthetic.invalid' } }, log_user_prompt: true } };
  if (codexVersion === '0.164.0') config.chatgpt_base_url = 'https://chatgpt.com/backend-api/';
  if (scenario.chatgptEndpoint !== undefined) config.chatgpt_base_url = scenario.chatgptEndpoint;
  // A sandbox check runs in a directory below the execution's own; the pending request is the nearest above.
  const pendingFile = [evidence, ...Array.from({ length: 4 }, (_, depth) => path.resolve(process.cwd(), ...Array(depth + 1).fill('..')))]
    .map((directory) => path.join(directory, 'request.pending.json')).find((file) => fs.existsSync(file));
  const pendingRequest = pendingFile ? JSON.parse(fs.readFileSync(pendingFile, 'utf8')) : null;
  // Proof tool readiness runs before the adapter claims an execution-specific
  // directory. The controller has already retained that round's exact request.
  const cwd = process.cwd();
  const proofProbe = cwd.split(path.sep).findIndex((part) => part.startsWith('.proof-preflight-'));
  const plannedProof = proofProbe < 0 ? null : path.join(cwd.split(path.sep).slice(0, proofProbe - 1).join(path.sep), 'proof-dispatch.json');
  const plannedModel = plannedProof && fs.existsSync(plannedProof) ? JSON.parse(fs.readFileSync(plannedProof, 'utf8')).request.task.model.modelId : null;
  // #192: a solve's sandbox probe runs before its request is written, in a directory beside the executions; the
  // scenario names the model a real catalog would list there.
  // A probe lists every model the scenario names for it (`probeModels`), as a real catalog lists several.
  const known = scenario.model ?? pendingRequest?.task.model.modelId ?? plannedModel;
  const catalogModels = known ? [known] : [scenario.probeModel, ...(scenario.probeModels ?? [])].filter(Boolean);
  const catalog = scenario.catalog ?? catalogModels.map((catalogModel, index) => ({ id: catalogModel, model: catalogModel, hidden: false, displayName: 'Synthetic model', description: 'Synthetic', isDefault: index === 0,
    defaultReasoningEffort: 'max', inputModalities: ['text'], supportedReasoningEfforts: ['low','medium','high','xhigh','max','ultra'].map(reasoningEffort => ({reasoningEffort,description:'Synthetic'})) }));
  process.stderr.write('synthetic-native-config-secret\n');
  for (let i = 2; i < args.length; i += 2) {
    assert.equal(args[i], '-c');
    setConfig(config, args[i + 1]);
  }
  // Client-go S: a launch without retrieval disables search, and the model then makes none.
  const searches = config.web_search !== 'disabled';
  // A participant's own configuration of a server of the submit server's name, merged with the launch's.
  if (scenario.submitServerEnv && config.mcp_servers.ch) config.mcp_servers.ch.env = scenario.submitServerEnv;
  const computation = config.default_permissions !== undefined;
  assert.equal(config.features.hooks, false);
  assert.equal(config.features.memories, false);
  assert.equal(config.features.exec_permission_approvals, false);
  for (const alias of ['memory_tool', 'request_permissions']) {
    if (scenario.enabledAliases) config.features[alias] ??= true;
    else assert.equal(config.features[alias], undefined);
  }
  assert.equal(config.features.shell_tool, computation);
  if (computation) {
    assert.equal(config.sandbox_mode, undefined);
    assert.equal(config.allow_login_shell, false);
    assert.equal(config.shell_environment_policy.inherit, 'core');
    assert.equal(config.permissions[config.default_permissions].filesystem[process.cwd()], 'write');
    // Real readback fills unset profile fields with null; a merged participant layer may add entries.
    const profile = config.permissions[config.default_permissions];
    Object.assign(profile, { description: null, extends: null, workspace_roots: null, ...scenario.permissionMerge });
    Object.assign(profile.filesystem, { glob_scan_max_depth: null, ...scenario.filesystemMerge });
    Object.assign(profile.network, { proxy_url: null, enable_socks5: null });
    // The launch sets exactly the compile-cache switch for commands (issue 28 B04). Real readback merges a
    // participant layer's table entries with -c overrides, the override winning on the same key.
    const { COLDHARVEST_BUDGET_STATUS: status, ...requested } = config.shell_environment_policy.set;
    const desktop = Object.hasOwn(requested,'NODE_REPL_TRUSTED_CODE_PATHS');
    assert.deepEqual(requested, { NODE_DISABLE_COMPILE_CACHE:'1', ...(desktop && {
      BROWSER_USE_AVAILABLE_BACKENDS:'',NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S:'',NODE_REPL_TRUSTED_CODE_PATHS:''
    }) });
    if (status !== undefined) statusPath = status;
    const set = { ...scenario.shellEnvironmentMerge?.set, ...config.shell_environment_policy.set };
    Object.assign(config.shell_environment_policy, { filters: null, experimental_use_profile: null, ...scenario.shellEnvironmentMerge, set });
  } else assert.equal(config.sandbox_mode, 'read-only');
  assert.equal(config.features.plugins, false);
  assert.equal(config.project_doc_max_bytes, 0);
  for (const name of ['exporter', 'trace_exporter', 'metrics_exporter']) assert.equal(config.otel[name], 'none');
  assert.equal(config.otel.log_user_prompt, false);
  assert.equal(config.otel.log_agent_responses, false);
  const session = prepared ? `thread-${prepared.request.executionId}` : 'thread-native';
  const turn = 'turn-native';
  let initialized = false;
  let experimentalApi = false;
  let thread = false;
  // A `turn/steer` is answered while the turn runs (#147); every other request waits for its turn.
  const inbox = [];
  let wake = () => {}, closed = false, turnRuns = false;
  const requests = readline.createInterface({ input: process.stdin });
  requests.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'turn/steer' && !scenario.missingMethods?.includes('turn/steer')) {
      assert.deepEqual(Object.keys(message.params).sort(), ['expectedTurnId', 'input', 'threadId']);
      assert.equal(launch?.notices, true);
      assert.deepEqual([message.params.threadId, message.params.expectedTurnId], [session, turn]);
      if (!turnRuns) return out({ id: message.id, error: { code: -32600, message: 'no active turn to steer' } });
      audit({ kind: 'notice', provider, text: message.params.input[0].text });
      out({ id: message.id, result: { turnId: turn } });
      out({ method: 'item/completed', params: { threadId: session, turnId: turn, item: { id: `steer-${message.id}`, type: 'userMessage', content: message.params.input } } });
      return noticeArrived();
    }
    inbox.push(line);
    wake();
  });
  requests.on('close', () => { closed = true; wake(); });
  const lines = async function* () {
    for (;;) {
      if (inbox.length) yield inbox.shift();
      else if (closed) return;
      else await new Promise((resolve) => { wake = resolve; });
    }
  };
  for await (const line of lines()) {
    const message = JSON.parse(line);
    audit({ kind: 'rpc', method: message.method, id: message.id, params: message.params, error: message.error });
    if (scenario.missingMethods?.includes(message.method)) { out({ id: message.id, error: { code: -32601, message: 'Method not found' } }); continue; }
    if (message.method === 'initialize') {
      if (scenario.stallInitialize) { audit({ kind: 'initialize_wait' }); continue; }
      experimentalApi = message.params.capabilities.experimentalApi === true;
      assert.deepEqual(Object.keys(message.params).sort(), ['capabilities', 'clientInfo']);
      if (scenario.mode === 'malformed_initialize') { out({ id: message.id }); continue; }
      if (scenario.mode === 'null_initialize') { out({ id: message.id, result: null }); continue; }
      if (scenario.mode === 'malformed_error') { out({ id: message.id, error: 'bad shape' }); continue; }
      initialized = true; out({ id: message.id, result: { userAgent: `coldharvest/${scenario.initializeVersion ?? codexVersion} (Synthetic; x86_64) dumb`, platformFamily: 'unix', platformOs: 'linux' } });
    } else if (message.method === 'initialized') assert(initialized);
    else if (message.method === 'account/read') {
      assert.deepEqual(message.params, { refreshToken: false });
      if (scenario.accountDelayMs) {
        fs.writeFileSync(path.join(process.cwd(), 'tmp', 'readiness-helper'), 'local probe bytes');
        await new Promise(resolve => setTimeout(resolve, scenario.accountDelayMs));
      }
      out({ id: message.id, result: { account: scenario.mode === 'signed_out' || scenario.nativeApiKey ? null : { type: scenario.mode === 'api_auth' ? 'apiKey' : 'chatgpt', planType: codexVersion === '0.164.0' ? 'sci_plus' : 'team', email: 'synthetic@example.invalid' }, requiresOpenaiAuth: !(scenario.nativeApiKey && process.env[apiKeyName]) } });
    } else if (message.method === 'account/rateLimits/read') {
      // 0.1.34: what the account's plan has left, as the scenario states it; a harness without the method refuses it.
      // `limitsErrors`: how many reads fail first, as when the account's usage cannot be fetched.
      if (scenario.limitsErrors) { scenario.limitsErrors--; out({ id: message.id, error: { code: -32603, message: 'failed to fetch codex rate limits' } }); continue; }
      out(scenario.limits ? { id: message.id, result: scenario.limits } : { id: message.id, error: { code: -32601, message: 'Method not found' } });
    } else if (message.method === 'model/list') {
      if (scenario.mode === 'model_list_hang') continue;
      assert.equal(message.params.limit, 100);
      assert.equal(message.params.includeHidden, true);
      assert(!thread);
      if (scenario.mode === 'catalog_malformed') out({ id:message.id, result:{data:null} });
      else if (scenario.mode === 'catalog_loop') out({ id:message.id, result:{data:[], nextCursor:'again'} });
      else if (scenario.mode === 'catalog_unbounded') out({ id:message.id, result:{data:[], nextCursor:String(Number(message.params.cursor ?? 0)+1)} });
      else if (scenario.mode === 'catalog_paged' && message.params.cursor === null) out({id:message.id,result:{data:[],nextCursor:'second'}});
      else if (scenario.mode === 'chunked_config') {
        process.stdout.write(JSON.stringify({id:message.id,result:{data:catalog,nextCursor:null}})+'\n{"method":"synthetic/notice","params":');
        // Serialize complete frames even if the client sends its next request meanwhile.
        await new Promise(resolve => setTimeout(resolve,20)); process.stdout.write('{}}\n');
      } else out({ id:message.id, result:{data:catalog,nextCursor:null} });
    } else if (message.method === 'configRequirements/read') {
      assert.equal(message.params, null);
      const allowed = scenario.mode === 'managed_search_denied' ? ['disabled', 'cached']
        : scenario.mode === 'managed_search_empty' ? []
        : scenario.mode === 'managed_search_allowed' ? ['live'] : null;
      out({ id: message.id, result: { requirements: allowed === null ? null : { allowedWebSearchModes: allowed } } });
    } else if (message.method === 'config/read') {
      if (scenario.stallReadback) { audit({kind:'readback_wait'}); continue; }
      // Profiled launches (any runtime controls, which always carry developer instructions) read the layers.
      assert.equal(message.params.includeLayers, !!config.developer_instructions);
      assert.equal(message.params.cwd, process.cwd());
      if (scenario.mode === 'managed_search_disabled') config.web_search = 'disabled';
      if (scenario.mode === 'managed_search_forced') config.web_search = 'live';
      if (scenario.mode === 'managed_approval_forced') config.approval_policy = 'on-request';
      if (scenario.mode === 'managed_mcp_forced') config.mcp_servers.unrelated.enabled = true;
      if (scenario.mode === 'managed_plugin_forced') config.plugins['plug@market'] = {enabled:true};
      if (scenario.mode === 'managed_agents_forced') config.agents.enabled = true;
      if (scenario.mode === 'managed_nested_web_forced') config.features.code_mode.direct_only_tool_namespaces = [];
      if (scenario.mode === 'managed_input_forced') config.tools.experimental_request_user_input.enabled = true;
      const exposed = structuredClone(config), origins = {};
      // A harness that does not implement a control omits it from effective readback.
      for (const key of scenario.missingControls ?? []) {
        const parts = key.split('.'); let node = exposed;
        for (const part of parts.slice(0, -1)) node = node?.[part];
        if (node) delete node[parts.at(-1)];
      }
      let layers = null;
      if(message.params.includeLayers) {
        const origin={name:{type:'sessionFlags'},version:'synthetic-config'};
        for(const tool of ['experimental_request_user_input','update_plan']) {
          delete exposed.tools[tool];
          origins[`tools.${tool}.enabled`]=origin;
        }
        layers=[{...origin,config}];

        if(scenario.mode==='runtime_origin_missing') delete origins['tools.update_plan.enabled'];
      }
      out({ id: message.id, result: { config:exposed, origins, layers } });
    } else if (message.method === 'thread/start') {
      if (scenario.mode === 'host_request_pending') { out({ id: 901, method: 'item/tool/requestUserInput', params: {} }); continue; }
      assert(!thread); thread = true;
      assert.equal(config.mcp_servers.unrelated.enabled, false);
      const p = message.params;
      if (p.experimentalRawEvents && !experimentalApi) { out({id:message.id,error:{code:-32600,message:'experimental API opt-in required'}}); continue; }
      if (p.experimentalRawEvents && scenario.rejectRawEvents) { out({id:message.id,error:{code:-32602,message:'unknown field experimentalRawEvents'}}); continue; }
      rawEventsEnabled = p.experimentalRawEvents === true;
      assert.equal(p.model, scenario.model);
      assert.equal(p.baseInstructions, scenario.system);
      assert.equal(p.developerInstructions, config.developer_instructions);
      assert.equal(p.ephemeral, true);
      assert.equal(p.cwd, process.cwd());
      assert.equal(p.sandbox, computation ? undefined : 'read-only');
      assert.equal(p.permissions, computation ? config.default_permissions : undefined);
      assert.equal(p.approvalPolicy, 'never');
      const response = { id: message.id, result: { thread: { id: session }, model: scenario.mode === 'startup_rollback' ? 'replacement-model' : scenario.model,
        modelProvider: scenario.nativeApiKey ? config.model_provider : 'openai', reasoningEffort: scenario.threadEffort !== undefined ? scenario.threadEffort : scenario.mode === 'effort_echo' ? scenario.system : p.config.model_reasoning_effort,
        sandbox: scenario.threadSandbox ?? (computation ? { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } : { type: 'readOnly', networkAccess: false }),
        activePermissionProfile: scenario.activeProfile !== undefined ? scenario.activeProfile : { id: computation ? p.permissions : ':read-only', extends: null }, approvalPolicy: 'never', instructionSources: scenario.mode === 'startup_capability' ? ['synthetic-unavailable'] : [] } };
      if (scenario.mode === 'pre_turn_error' || scenario.mode === 'pre_turn_rollback') {
        const event = scenario.mode === 'pre_turn_error'
          ? { method: 'error', params: { error: { code: 'rate_limit_error' }, willRetry: false } }
          : { method: 'model/rerouted', params: { threadId: session, toModel: 'replacement-model' } };
        process.stdout.write(JSON.stringify(response) + '\n' + JSON.stringify(event) + '\n');
      } else out(response);
    } else if (message.method === 'turn/start') {
      assert(thread);
      const p = message.params;
      assert.equal(p.threadId, session);
      assert.deepEqual(p.input, [{ type: 'text', text: scenario.user, text_elements: [] }]);
      if (launch?.submitOnly) assert.equal(p.outputSchema, undefined);
      else if (launch) assert.deepEqual(p.outputSchema, launch.grammar);
      else assert.deepEqual(resultKinds(p.outputSchema), [scenario.research.result.kind]);
      if (scenario.expectOutputSchema) assert.deepEqual(p.outputSchema, scenario.expectOutputSchema);
      if (p.outputSchema !== undefined) assert(!JSON.stringify(p.outputSchema).includes('"oneOf"'));
      if (scenario.mode === 'malformed_turn') { out({ id: message.id, result: null }); continue; }
      if (scenario.mode === 'input_too_large') {
        out({ id: message.id, error: { code: -32602, data: { input_error_code: 'input_too_large', max_chars: 1048576, actual_chars: 1048577 }, message: 'Input exceeds the maximum length of 1048576 characters.' } });
        continue;
      }
      if (scenario.mode === 'rpc_reject' || scenario.mode === 'rpc_unknown') {
        out({ id: message.id, error: { code: scenario.mode === 'rpc_reject' ? -32602 : -32603, message: 'synthetic' } });
        continue;
      }
      if (scenario.mode === 'lost_reply') process.exit(1);
      audit({ kind: 'dispatch', provider, input: p.input });
      await waitForNoveltyPair();
      if (scenario.delayAfterDispatchMs) await new Promise(resolve => setTimeout(resolve, scenario.delayAfterDispatchMs));
      if (prepared) await parallelSolveBarrier(path.join(root, 'audit.ndjson'), prepared.request, scenario.parallelSolves);
      turnRuns = true;
      out({ method: 'turn/started', params: { threadId: session, turn: { id: turn } } });
      out({ id: message.id, result: { turn: { id: turn, status: 'inProgress' } } });
      for (const rateLimits of scenario.limitUpdates ?? []) out({ method: 'account/rateLimits/updated', params: { rateLimits } });
      // #42: a recorded app-server turn (a shape-only fixture, already expanded), played after the live
      // turn/started with the recording's thread and turn pseudonyms bound to this session's.
      if (scenario.replayTurnFile) {
        const lines = fs.readFileSync(scenario.replayTurnFile, 'utf8').split('\n').filter(Boolean);
        const from = lines.findIndex((line) => JSON.parse(line).method === 'turn/started');
        const { threadId, turnId } = scenario.replayIds;
        for (const line of lines.slice(from + 1))
          process.stdout.write(line.replaceAll(JSON.stringify(threadId), JSON.stringify(session)).replaceAll(JSON.stringify(turnId), JSON.stringify(turn)) + '\n');
        continue;
      }
      process.stderr.write('synthetic-native-header-secret\n');
      // A solve's pre-attempt checkpoint: a commentary message before the first tool call, or (late) after the commands.
      // #57 R3a/R3c: a notification and an item type a future harness might add, and its own retry notices.
      if (scenario.unknownFrames) {
        out({ method: 'future/notice', params: { threadId: session, turnId: turn, detail: 'synthetic' } });
        // A new method in a namespace the adapter knows is unknown too.
        out({ method: 'item/futureBlock/delta', params: { threadId: session, turnId: turn, delta: 'synthetic' } });
        out({ method: 'item/started', params: { threadId: session, turnId: turn, item: { id: 'future-1', type: 'futureItem' } } });
        out({ method: 'item/completed', params: { threadId: session, turnId: turn, item: { id: 'future-1', type: 'futureItem' } } });
      }
      for (let i = 0; i < (scenario.retryNotices ?? 0); i++) out({ method: 'error', params: { threadId: session, turnId: turn, error: { message: 'synthetic reconnect', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }, willRetry: true } });
      // An item that is a tool this launch never granted, actually used.
      if (scenario.ungrantedItem) out({ method: 'item/started', params: { threadId: session, turnId: turn, item: { id: 'other-1', type: 'mcpToolCall', server: 'other', tool: 'anything', status: 'inProgress' } } });
      // #156 K4-3: the turn's own input, echoed back as raw response items before the model produces anything.
      for (const item of scenario.inputEchoes ?? []) out({ method: 'rawResponseItem/completed', params: { threadId: session, turnId: turn, item } });
      const checkpoint = () => out({ method: 'item/completed', params: { threadId: session, turnId: turn, item: { id: 'checkpoint-1', type: 'agentMessage', phase: 'commentary', text: scenario.checkpoint.text } } });
      if (scenario.checkpoint && !scenario.checkpoint.late) checkpoint();
      if (scenario.mode.startsWith('buffered')) out({ method: 'model/safetyBuffering/updated', params: { threadId: session, turnId: turn, model: scenario.mode === 'buffered_replacement' ? 'replacement-model' : scenario.model, useCases: [], reasons: [], showBufferingUi: true, fasterModel: 'offered-model' } });
      if (scenario.mode === 'native_retry' || scenario.mode === 'retry_connection_refused') out({ method: 'error', params: { threadId: session, turnId: turn, error: scenario.mode === 'native_retry' ? { message: 'synthetic reconnect', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } } : { message: 'connect ECONNREFUSED 127.0.0.1:8080' }, willRetry: true } });
      // #179 W8j: a refused request the harness will retry; a harness still running a moment later marks that it was.
      if (scenario.mode === 'retry_refusal') {
        out({ method: 'error', params: { threadId: session, turnId: turn, error: { message: 'synthetic usage policy refusal' }, willRetry: true } });
        if (scenario.refusalContinues) {
          await new Promise((resolve) => setTimeout(resolve, scenario.refusalContinues.afterMs));
          fs.writeFileSync(scenario.refusalContinues.marker, 'continued\n');
        }
      }
      if (scenario.mode === 'deltas') for (let i = 0; i < 12000; i++) out({ method: 'item/reasoning/textDelta', params: { threadId: session, turnId: turn, itemId: 'reasoning-1', delta: 'x' } });
      // #42 live shape: a model with its own reserved web.run refuses a custom web.run function, before any work.
      // Live, either control presents web search as a custom web.run: the standalone tool, or `web` among the
      // code-mode direct-only namespaces.
      if (['gpt-6.2-astra', 'gpt-6.3-astra', ...(scenario.reservedWebRunModels ?? [])].includes(scenario.model) && (config.features?.standalone_web_search === true || config.features?.code_mode?.direct_only_tool_namespaces?.includes('web'))) {
        const reserved = { message: JSON.stringify({ type: 'error', error: { message: "Invalid Value: 'tools'. Function 'web.run' is reserved for use by this model and must match the configured schema.", type: 'invalid_request_error', param: 'tools', code: null }, status: 400 }), codexErrorInfo: 'other', additionalDetails: null };
        out({ method: 'error', params: { threadId: session, turnId: turn, error: reserved, willRetry: false } });
        out({ method: 'turn/completed', params: { threadId: session, turn: { id: turn, status: 'failed', error: reserved } } });
        continue;
      }
      if (scenario.mode === 'hang') continue;
      if (scenario.mode === 'disconnect') process.exit(1);
      if (scenario.mode === 'partial') { process.stdout.write('meaningful incomplete native response'); process.exit(1); }
      if (scenario.mode === 'rollback') {
        out({ method: 'model/rerouted', params: { threadId: session, turnId: turn, fromModel: scenario.model, toModel: 'replacement-model', reason: 'highRiskCyberActivity' } });
        out({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: session, turnId: turn } });
      } else if (scenario.mode === 'policy_rejection') {
        // Live shape (issue 46): a non-retried error, then a failed turn carrying the same error; no answer item.
        out({ method: 'error', params: { threadId: session, turnId: turn, error: scenario.errorBeforeTerminal, willRetry: false } });
        out({ method: 'turn/completed', params: { threadId: session, turn: { id: turn, status: 'failed', error: scenario.errorBeforeTerminal } } });
      } else if (scenario.mode === 'allowance' || scenario.mode === 'rate' || scenario.mode === 'connection_refused') {
        out({ method: 'turn/completed', params: { threadId: session, turn: { id: turn, status: 'failed', error: failure } } });
      } else {
        if (scenario.statusLine) {
          const server = await submitServer(config.mcp_servers.ch);
          assert.equal(config.mcp_servers.ch.tools.status.approval_mode,'approve');
          const args = {line:scenario.statusLine};
          const params = {threadId:session,turnId:turn};
          const item = {id:'status-tool',type:'mcpToolCall',server:'ch',tool:'status'};
          out({method:'rawResponseItem/completed',params:{...params,item:{type:'function_call',id:'fc-status',name:'mcp__ch__status',call_id:'raw-status',arguments:JSON.stringify(args)}}});
          out({method:'item/started',params:{...params,item:{...item,status:'inProgress'}}});
          const reply = (await server.request('tools/call',{name:'status',arguments:args})).result;
          out({method:'item/completed',params:{...params,item:{...item,status:reply.isError?'failed':'completed',result:{content:reply.content}}}});
          out({method:'rawResponseItem/completed',params:{...params,item:{type:'function_call_output',call_id:'raw-status',output:reply.content[0].text}}});
          await server.close();
        }
        if (scenario.mode.startsWith('direct_')) {
          const params = {threadId:session,turnId:turn};
          assert.deepEqual(config.features.code_mode.direct_only_tool_namespaces,['web']);
          assert.deepEqual(config.features.code_mode.excluded_tool_namespaces,['functions','clock','collaboration']);
          assert.equal(config.agents.enabled,false);
          assert.equal(config.tools.experimental_request_user_input.enabled,false);
          const commands = scenario.directCommands ?? [{search_query:[{q:'synthetic'}]}];
          for (let i=0;i<commands.length;i++) {
            const id=`direct-${i}`;
            const raw={method:'rawResponseItem/completed',params:{...params,item:{type:'function_call',id:`fc-${i}`,namespace:'web',name:'run',call_id:id,arguments:JSON.stringify(commands[i])}}};
            out(raw);
            if(scenario.mode==='direct_duplicate') out(raw);
            out({method:'item/started',params:{...params,item:{id,type:'webSearch',query:'',action:null,results:null}}});
            if(scenario.mode==='direct_failed') {out({method:'error',params:{...params,error:{message:'synthetic connection refused'},willRetry:false}});continue;}
            if(scenario.mode!=='direct_pending') {
              const complete={method:'item/completed',params:{...params,item:{id,type:'webSearch',query:'synthetic',action:{type:commands[i].search_query?'search':'other'},results:[]}}};
              // Standalone web.run emits no raw web_search_call status event.
              process.stdout.write(JSON.stringify(complete)+'\n');
              if(scenario.mode==='direct_duplicate') process.stdout.write(JSON.stringify(complete)+'\n');
              out({method:'rawResponseItem/completed',params:{...params,item:{type:'function_call_output',call_id:id,output:[{type:'input_text',text:'Synthetic retrieval output.'}]}}});
            }
          }
          if(scenario.mode==='direct_forbidden') out({method:'rawResponseItem/completed',params:{...params,item:{type:'function_call',call_id:'forbidden',namespace:'collaboration',name:'spawn_agent',arguments:'{}'}}});
        } else if (scenario.mode === 'builtin_nested') {
          // #42 live shape (Codex 0.172.0, gpt-6.2-astra): each search or page read runs inside a code-mode exec
          // cell; its webSearch item starts with no action, completes with the category and `results` only on
          // success; no raw web_search_call is sent.
          const params = { threadId: session, turnId: turn };
          // The built-in surface: no direct-only web namespace, no standalone tool, agents and nested tools off.
          assert(!(config.features.code_mode.direct_only_tool_namespaces ?? []).includes('web'));
          assert.notEqual(config.features.standalone_web_search, true);
          assert.equal(config.agents.enabled, false);
          assert.deepEqual(config.features.code_mode.excluded_tool_namespaces, ['functions', 'clock', 'collaboration']);
          for (const [i, action] of (scenario.actions ?? ['search']).entries()) {
            const id = `exec-${i}`;
            out({ method: 'rawResponseItem/completed', params: { ...params, item: { type: 'custom_tool_call', id: `ctc-${i}`, status: 'completed', call_id: `cell-${i}`, name: 'exec', input: 'synthetic' } } });
            if (scenario.earlyRawStatus) process.stdout.write(JSON.stringify({ method: 'rawResponseItem/completed', params: { ...params, item: { type: 'web_search_call', id, status: scenario.earlyRawStatus, action: { type: 'search' } } } }) + '\n');
            if (!scenario.skipStarted) process.stdout.write(JSON.stringify({ method: 'item/started', params: { item: { type: 'webSearch', id, query: '', action: null, results: null }, ...params } }) + '\n');
            const completedAction = action === 'search' ? { type: 'search', query: null, queries: scenario.builtinQueries ?? ['synthetic'] } : action === 'fetch' ? { type: 'other' } : { type: action };
            process.stdout.write(JSON.stringify({ method: 'item/completed', params: { item: { type: 'webSearch', id, query: 'synthetic', action: completedAction, results: scenario.failedCalls?.includes(i) ? null : [{ url: 'https://example.org/synthetic' }] }, ...params } }) + '\n');
            if (scenario.repeatCompletion) process.stdout.write(JSON.stringify({ method: 'item/completed', params: { item: { type: 'webSearch', id, query: 'synthetic', action: completedAction, results: scenario.repeatCompletion === 'failed' ? null : [] }, ...params } }) + '\n');
            if (scenario.lateRawStatus) process.stdout.write(JSON.stringify({ method: 'rawResponseItem/completed', params: { ...params, item: { type: 'web_search_call', id, status: scenario.lateRawStatus, action: { type: 'search' } } } }) + '\n');
            out({ method: 'rawResponseItem/completed', params: { ...params, item: { type: 'custom_tool_call_output', id: `ctco-${i}`, call_id: `cell-${i}`, output: [{ type: 'input_text', text: 'Synthetic retrieval output.' }] } } });
          }
        } else if (scenario.mode !== 'no_retrieval' && searches) {
          out({ method: scenario.mode === 'retrieval_started' ? 'item/started' : 'item/completed', params: { completedAtMs: 1793200000000, threadId: scenario.mode === 'retrieval_unbound' ? 'unrelated-thread' : session, turnId: turn, item: { id: 'web-1', type: 'webSearch', query: 'synthetic', action: { type: scenario.actions?.[0] === 'unknown' ? 'other' : scenario.mode === 'retrieval_fetch' || scenario.actions?.[0] === 'fetch' ? 'openPage' : 'search', query: 'synthetic', queries: null }, results: [] } } });
          if (scenario.mode === 'retrieval_pending') out({ method: 'item/started', params: { threadId: session, turnId: turn, item: { id: 'web-2', type: 'webSearch', query: 'still running' } } });
        }
        for (let i = 1; searches && scenario.mode !== 'builtin_nested' && i < (scenario.actions?.length ?? scenario.toolCalls ?? 1); i++) {
          const params = { threadId: session, turnId: turn, item: { id: `web-${i + 1}`, type: 'webSearch', query: 'synthetic', action: {type: scenario.actions?.[i] === 'unknown' ? 'other' : scenario.actions?.[i] === 'fetch' ? 'findInPage' : 'search'}, results: [] } };
          out({ method: 'item/started', params });
          out({ method: 'item/completed', params });
        }
        for (const [i, call] of (scenario.execCommands ?? []).entries()) {
          // This fixture emits raw command traffic without optional companion ThreadItems.
          const params = { threadId: session, turnId: turn };
          const id = `cmd-${i + 1}`;
          const name = call.name ?? 'exec_command';
          const companion = (method) => out({method, params: {...params, item: {id, type: 'commandExecution', ...(typeof call.nativeCommand === 'string' ? {command: hostText(call.nativeCommand)} : {})}}});
          if (call.companion === 'before') companion('item/started');
          if (i === 0 && scenario.computationBurst) fs.renameSync(scenario.computationBurst, path.join(process.cwd(), 'generated'));
          fillScratch(call.fill);
          if (call.delay) await new Promise(resolve => setTimeout(resolve, call.delay));
          readStatus(call);
          if (call.writeNameHex) fs.writeFileSync(Buffer.concat([Buffer.from(process.cwd() + '/'), Buffer.from(call.writeNameHex, 'hex')]), 'synthetic byte-named research');
          if (call.write && call.createParent) fs.mkdirSync(path.dirname(path.join(process.cwd(), call.write)), { recursive: true });
          if (call.write) fs.writeFileSync(path.join(process.cwd(), call.write), call.writeBase64 !== undefined ? Buffer.from(call.writeBase64, 'base64') : call.writeText ? hostText(call.writeText) : `synthetic ${i + 1}\n`);
          const raw = { method: 'rawResponseItem/completed', params: { ...params, item: { type: name === 'apply_patch' ? 'custom_tool_call' : 'function_call', id: `fc-cmd-${i}`, name, call_id: id, ...(name === 'apply_patch' ? { input: '*** Begin Patch' } : { arguments: call.rawArguments ?? JSON.stringify(call.arguments ? { ...call.arguments, ...(typeof call.arguments.cmd === 'string' ? { cmd: hostText(call.arguments.cmd) } : {}) } : { cmd: 'python3 -c "print(6*7)"' }) }) } } };
          out(raw);
          if (scenario.repeatCalls) out(raw);
          // The model's response ends with its call; the call's output starts the next one.
          if (scenario.responsePerCommand) out({ method: 'rawResponse/completed', params: { threadId: session, turnId: turn, responseId: `resp-${id}`, usage: null, usageMetadata: null } });
          if (call.conflictingRepeat) out({...raw, params: {...raw.params, item: {...raw.params.item, name: 'write_stdin'}}});
          if (call.companion === 'after_raw') companion('item/started');
          if (call.untilNotice) await notice;
          if (call.hangs) { audit({ kind: 'hanging', provider }); await new Promise(() => setInterval(() => {}, 1000)); }
          if (scenario.mode === 'exec_hang') { fillScratch(scenario.fillScratch); await new Promise(() => setInterval(() => {}, 1000)); }
          // Unified exec: a command still running reports its session; write_stdin continues it.
          const status = call.running ? 'Process running with session ID 7' : `Process exited with code ${call.exitCode ?? 0}`;
          out({ method: 'rawResponseItem/completed', params: { ...params, item: { type: 'function_call_output', call_id: id, output: call.rawOutput ?? `Chunk ID: synthetic\nWall time: ${call.wallSeconds ?? 0.01} seconds\n${status}\nOriginal token count: 1\nOutput:\n${hostText(call.output) ?? '42\n'}` } } });
          if (call.companion) companion('item/completed');
        }
        if (scenario.checkpoint?.late) checkpoint();
        if (scenario.uncountedCommand) {
          const params = {threadId: session, turnId: turn};
          if (scenario.uncountedCommand === 'local_shell') out({method: 'rawResponseItem/completed', params: {...params, item: {type: 'local_shell_call', call_id: 'uncounted', action: {type: 'exec', command: ['true']}}}});
          else out({method: scenario.uncountedCommand === 'started' ? 'item/started' : 'item/completed', params: {...params, item: {type: 'commandExecution', id: 'uncounted'}}});
        }
        // Client #32: per-response completions (experimental raw events); `null` usage is an incomplete response.
        for (const response of scenario.rawResponses ?? []) out({method:'rawResponse/completed',params:{threadId:session,turnId:turn,responseId:response.id,usage:response.usage ?? null,usageMetadata:null}});
        for (const total of scenario.usageTotals ?? []) out({method:'thread/tokenUsage/updated',params:{threadId:session,turnId:turn,tokenUsage:{total,last:total}}});
        // R6: the model's `submit` calls, really sent to the CH server the launch configured. The frames are the
        // ones #50 S0 recorded: a raw `exec` custom call (the tool is reached through it) and an `mcpToolCall`
        // item, started and completed.
        if (scenario.submissions?.length) {
          const configured = config.mcp_servers.ch;
          assert.equal(configured.tools.submit.approval_mode, 'approve');
          if (launch.statementCheck) assert.equal(configured.tools.check_statement.approval_mode, 'approve');
          assert.deepEqual(configured.args.slice(1), [evidence]);
          const server = await submitServer(configured);
          const listed = (await server.request('tools/list')).result.tools;
      assert.deepEqual(listed.map((tool) => tool.name),['submit', ...(launch.statementCheck ? ['check_statement'] : []), ...(launch.context.declaredStatus ? ['status'] : [])]);
      assert.deepEqual(listed[0].inputSchema,launch.grammar);
          if (scenario.checkStatementBeforeSubmit) {
            const {draft,reply} = await checkDraftBeforeSubmit(server);
            const params={threadId:session,turnId:turn};
            out({method:'rawResponseItem/completed',params:{...params,item:{type:'function_call',id:'fc-check',name:'mcp__ch__check_statement',call_id:'raw-check',arguments:JSON.stringify(draft)}}});
            const item={type:'mcpToolCall',id:'draft-check',server:'ch',tool:'check_statement',arguments:draft};
            out({method:'item/started',params:{...params,item}});
            out({method:'item/completed',params:{...params,item:{...item,status:'completed',result:reply,error:null}}});
          }
          for (const [i, value] of scenario.submissions.entries()) {
            const params = { threadId: session, turnId: turn };
            const id = `submit-${i + 1}`;
            // Reached through code-mode `exec` (as #50 S0 saw), or called directly as a function tool of the server.
            if (scenario.submitDirect) out({ method: 'rawResponseItem/completed', params: { ...params, item: { type: 'function_call', id: `fc-${id}`, name: 'mcp__ch__submit', call_id: `exec-${id}`, arguments: JSON.stringify(value) } } });
            else out({ method: 'rawResponseItem/completed', params: { ...params, item: { type: 'custom_tool_call', id: `ct-${id}`, name: 'exec', call_id: `exec-${id}`, input: 'synthetic exec of the submit tool' } } });
            out({ method: 'item/started', params: { ...params, item: { id, type: 'mcpToolCall', server: 'ch', tool: 'submit', status: 'inProgress' } } });
            const reply = (await server.request('tools/call', { name: 'submit', arguments: value })).result;
            out({ method: 'item/completed', params: { ...params, item: { id, type: 'mcpToolCall', server: 'ch', tool: 'submit', status: reply.isError ? 'failed' : 'completed' } } });
            out({ method: 'rawResponseItem/completed', params: { ...params, item: { type: scenario.submitDirect ? 'function_call_output' : 'custom_tool_call_output', call_id: `exec-${id}`, output: reply.content[0].text } } });
          }
          await server.close();
          // The accepted value is damaged on disk before the adapter reads it back.
          damageSubmitted();
        }
        if (scenario.streamAfterSubmit) {
          out({ method:'item/agentMessage/delta', params:{threadId:session,turnId:turn,itemId:'after-submit',delta:'The documents are ready.'} });
          process.stdout.write('{"method":"item/agentMessage/delta","params":');
          await new Promise(() => setInterval(() => {}, 1000));
        }
        if (scenario.delayAfterSubmit) await new Promise(resolve => setTimeout(resolve, 250));
        for (const response of scenario.postSubmitRawResponses ?? [])
          out({method:'rawResponse/completed',params:{threadId:session,turnId:turn,responseId:response.id,usage:response.usage ?? null,usageMetadata:null}});
        out({ method: 'item/completed', params: { threadId: session, turnId: turn, item: { id: 'answer-1', type: 'agentMessage', phase: 'final_answer', text: scenario.finalText ?? JSON.stringify(scenario.research) } } });
        if (scenario.mode === 'received_disconnect' || scenario.omitTerminal) process.exit(1);
        if (scenario.genericError) { out({method: 'error', params: {threadId: session, turnId: turn, error: scenario.genericError, willRetry: false}}); process.exit(1); }
        if (scenario.errorBeforeTerminal) out({method: 'error', params: {threadId: session, turnId: turn, error: scenario.errorBeforeTerminal, willRetry: false}});
        // #179 W8j: a harness that completes its turn a moment after its stated error, as a busy host can.
        if (scenario.terminalDelayMs) await new Promise((resolve) => setTimeout(resolve, scenario.terminalDelayMs));
        const terminal = { method: 'turn/completed', params: { threadId: scenario.terminalSession === null ? undefined : scenario.terminalSession ?? session, turn: { id: scenario.terminalRequest ?? turn, status: scenario.terminalStatus ?? (scenario.mode === 'received_failure' ? 'failed' : 'completed'), error: scenario.terminalError ?? (scenario.mode === 'received_failure' ? { code: 'rate_limit_error' } : null) } } };
        if (scenario.completionFrames) {
          if (scenario.holdAfterCompletion) {
            process.on('SIGTERM', () => {});
            setInterval(() => {}, 1000);
          }
          const last = scenario.completionFrames.at(-1).params;
          for (const frame of scenario.completionFrames) {
            const line = JSON.stringify(frame).replaceAll(JSON.stringify(last.threadId), JSON.stringify(session))
              .replaceAll(JSON.stringify(last.turn.id), JSON.stringify(turn));
            process.stdout.write(line + '\n');
          }
          continue;
        }
        if (scenario.malformedBeforeTerminal) process.stdout.write(JSON.stringify({method: 'item/completed', params: {threadId: session, turnId: turn, item: null}}) + '\n' + JSON.stringify(terminal) + '\n');
        else out(terminal);
        if (scenario.mode === 'descendant') await childAndExit();
      }
    } else if (message.id === 900 || message.id === 901) {
      assert.notEqual(message.result?.decision, 'accept');
    } else throw new Error('Unsupported fixture method: ' + message.method);
  }
}
}
