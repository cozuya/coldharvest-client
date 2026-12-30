#!/usr/bin/env node
// The per-execution CH stdio tool server. Only submit records a final answer.
// On opted-in statement drafts, check_statement delegates a bounded diagnostic build to the local checker.
// Usage: node submit-server.js <execution directory>
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { credentialCheck } from '../providers/credential-fingerprint.ts';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  declaredStatusSchema,
  statusToolDefinition,
  submitToolDescription,
  submitToolName,
  transportLimits,
} from '@coldharvest/contracts/go-v2';
import { controlCharacterRule } from './output.ts';
import { repairLatex } from './latex-repair.ts';
import { explainedReply } from './rejections.ts';
import { codexSubmitDescription } from './schema-shape.ts';
import {
  acceptedSubmissionFile,
  provisionalSubmissionFile,
  explainedValue,
  invalidMenuNotes,
  reconcileSubmissions,
  submissionIssues,
  submissionVerdict,
  submissionLogFile,
  submitSpecSchema,
  withoutMenuNotes,
} from './submit.ts';

const directory = process.argv[2];
if (!directory || !path.isAbsolute(directory)) process.exit(2);
// The prepared request names the role, its grammar and the identities an answer must bind.
const prepared = JSON.parse(readFileSync(path.join(directory, 'prepared.json'), 'utf8'));
const { launch } = submitSpecSchema.parse(prepared).request.task;
const containsCredential = prepared.request.task.model?.mode === 'api_key' ? credentialCheck(directory) : null;
const send = (message: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const checkEnabled = launch.outputRole === 'verify_statement' && launch.statementCheck;
// #179 W8n: on Codex (every OpenAI route, a subscription's or an API key's) code mode declares this tool's deeper parts
// as `unknown`, and only its description reaches the model whole, so there it also states the argument's shape. A
// publication's draft and README review keep the plain description their settlement records.
const submitDescription =
  prepared.request.task.model?.provider === 'openai' &&
  launch.outputRole !== 'publish' &&
  launch.outputRole !== 'verify_review'
    ? codexSubmitDescription(submitToolDescription, launch.grammar)
    : submitToolDescription;
// Verify V1 (CH-119): a formalizer's submission passes the final checker's source audit before it is accepted.
const sourceAuditEnabled = launch.outputRole === 'formalize';
// The contract checks the publish envelope. Bind the documents to this author's input before accepting
// them, on the same turn as the call. Other roles never load the Markdown parser.
const checkPublication =
  launch.outputRole === 'publish'
    ? (await import('./publish/draft.ts')).publicationSubmissionCheck(prepared.request.user)
    : null;
// Read the immutable preparation before opening stdin or reconciling counters.
// Older preparations accept inline on the same event turn as the complete call.
// An unreadable context still takes the fail-closed inspection path.
const displayRepairEnabled = checkEnabled
  ? await import('./statement-check.ts')
      .then(({ statementDisplayRepairEnabled }) => statementDisplayRepairEnabled(directory))
      .catch(() => true)
  : false;
// A harness may start the server more than once for one execution: the count continues from the log, and
// an output that was already accepted stays the output.
const logFile = path.join(directory, submissionLogFile),
  outputFile = path.join(directory, acceptedSubmissionFile);
/** Whole or not at all: a reader never finds half a file, whenever this process is stopped. */
const replace = (file: string, text: string) => {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
};
// An earlier server of this execution may have been stopped between its two writes or inside the second.
// The files are brought into agreement first, and the log is left ending on a complete line, so that
// nothing written from here on is appended to a fragment.
const provisionalFile = path.join(directory, provisionalSubmissionFile);
const before = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
const earlier = reconcileSubmissions(
  before,
  existsSync(outputFile) ? readFileSync(outputFile) : null,
  existsSync(provisionalFile) ? readFileSync(provisionalFile) : null
);
if (earlier.text !== before) replace(logFile, earlier.text);
let calls = earlier.lines.length;
let displayRepairIssued = earlier.lines.some(({ issues }) =>
  issues.some(({ rule }) => rule === 'statement_display_limit')
);
// #179: refusals for control characters so far, across restarts of this execution's server.
let controlRefusals = earlier.lines.filter(({ provisional }) => provisional).length;

let inspecting = false;
const closed = new AbortController();
const input = createInterface({ input: process.stdin });
input.once('close', () => closed.abort());
input.on('line', (line): void => {
  if (!line.trim()) return;
  let message: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (method === 'initialize')
    return void send({
      id,
      result: {
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'coldharvest-submit', version: '1' },
      },
    });
  if (method === 'ping') return void send({ id, result: {} });
  if (method === 'tools/list')
    return void send({
      id,
      result: {
        tools: [
          { name: submitToolName, description: submitDescription, inputSchema: launch.grammar },
          ...(checkEnabled
            ? [
                {
                  name: 'check_statement',
                  description:
                    'Build the complete draft in the pinned Lean sandbox. Returns diagnostics only. Four calls per execution.',
                  inputSchema: launch.grammar,
                },
              ]
            : []),
          ...(launch.context.declaredStatus ? [statusToolDefinition] : []),
        ],
      },
    });
  if (method === 'tools/call') {
    if (containsCredential?.(JSON.stringify(params?.arguments ?? {})))
      return void send({
        id,
        result: { isError: true, content: [{ type: 'text', text: 'Tool input contains private account data.' }] },
      });
    if (checkEnabled && params?.name === 'check_statement') {
      const respond = (diagnostics: unknown) =>
        send({ id, result: { content: [{ type: 'text', text: JSON.stringify({ diagnostics }) }] } });
      if (existsSync(outputFile))
        return void respond([
          { file: null, line: null, column: null, message: 'This execution has already submitted its statement.' },
        ]);
      void import('./statement-check.ts')
        .then(({ checkStatement }) => checkStatement(directory, params.arguments, closed.signal))
        .then(respond, () =>
          respond([{ file: null, line: null, column: null, message: 'Local statement check unavailable.' }])
        );
      return;
    }
    if (launch.context.declaredStatus && params?.name === statusToolDefinition.name) {
      const status = declaredStatusSchema.safeParse(params.arguments);
      return void send({
        id,
        result: {
          ...(status.success ? {} : { isError: true }),
          content: [{ type: 'text', text: status.success ? status.data.line : 'Invalid public status line.' }],
        },
      });
    }
    if (params?.name !== submitToolName) return void send({ id, error: { code: -32602, message: 'Unknown tool' } });
    let value: unknown = params.arguments ?? {};
    const verdict = submissionVerdict(launch, value, checkPublication);
    let { issues } = verdict;
    // Scout latency (L2): a scout whose only fault is some menu notes is not sent back to rewrite its whole answer.
    // The notes that break the rule are dropped (the picks never are), the rest is accepted as sent, and the reply
    // and the log say what was dropped.
    let dropped: { count: number; lines: string } | null = null;
    if (launch.outputRole === 'scout' && issues.length && issues.every(({ rule }) => rule === 'scout_menu_notes')) {
      const bad = invalidMenuNotes(value);
      const trimmed = bad.length ? withoutMenuNotes(value, bad) : null;
      if (trimmed && !submissionIssues(launch, trimmed).length) {
        const explained = explainedReply(issues, explainedValue('scout', value), launch.context);
        dropped = { count: bad.length, lines: explained.split('\n').slice(2).join('\n') };
        value = trimmed;
        issues = [];
      }
    }
    // #179: a model that cannot change how its tool call escapes LaTeX does not stall a paid run. After two refusals
    // for control characters alone, the value is accepted, as delivery accepts it, and the reply says so. 0.1.34: with
    // every command put back whose loss is certain (`repairLatex`); the harness's own capture keeps it as sent.
    const tolerated =
      issues.length > 0 && issues.every(({ rule }) => rule === controlCharacterRule) && controlRefusals >= 2;
    // A command put back is one character longer: text that then breaks another rule (a length limit) stays as sent.
    const mended = (sent: unknown) => {
      const repaired = repairLatex(sent);
      return submissionIssues(launch, repaired).every(({ rule }) => rule === controlCharacterRule) ? repaired : sent;
    };
    if (tolerated) {
      issues = [];
      value = mended(value);
    }
    const text = JSON.stringify(value);
    const finish = (rejection?: { issue: { path: string; rule: string }; reply: string }) => {
      if (rejection) issues.push(rejection.issue);
      calls++;
      // The first accepted submission is the output. It is written once; later calls are counted only.
      // The value is in place, whole, before the line that names it: a stop between the two is repaired from
      // the value at the next start, and by the adapter when it reads these files.
      const first = !issues.length && !earlier.lines.some((line) => line.output) && !existsSync(outputFile);
      if (first) replace(outputFile, text);
      // #179: a value refused for control characters alone is kept, before its line, as the fallback output.
      const provisional = !rejection && issues.length > 0 && issues.every(({ rule }) => rule === controlCharacterRule);
      const stored = provisional ? JSON.stringify(mended(value)) : text;
      if (provisional) {
        replace(provisionalFile, stored);
        controlRefusals++;
      }
      // Shape only: what was decided about each call, never what it contained.
      appendFileSync(
        logFile,
        `${JSON.stringify({
          call: calls,
          accepted: !issues.length,
          output: first,
          byteLength: Buffer.byteLength(stored),
          sha256: createHash('sha256').update(stored).digest('hex'),
          issues,
          ...(dropped ? { droppedNotes: dropped.count } : {}),
          ...(tolerated && !issues.length ? { acceptedWithControlCharacters: true } : {}),
          ...(provisional ? { provisional: true } : {}),
        })}\n`,
        { mode: 0o600 }
      );
      if (rejection?.issue.rule === 'statement_display_limit') displayRepairIssued = true;
      if (closed.signal.aborted) return;
      // Client-go C: each rule in plain words, with the elements that break it (the log above stays shape-only).
      // An oversized value is not read again: its rejection needs no element named.
      const small = Buffer.byteLength(text) <= transportLimits.jsonBytes;
      const reply =
        tolerated && !issues.length
          ? 'accepted\nYour text still held control characters, usually LaTeX backslashes the JSON decoded. The commands that could be recognized were restored. Do not submit again.'
          : dropped
            ? `accepted\nDropped ${dropped.count === 1 ? '1 menu note that breaks' : `${dropped.count} menu notes that break`} the notes rule; your picks and everything else were accepted as sent. Do not submit again.\n${dropped.lines}`
            : (verdict.reply ??
              explainedReply(
                issues,
                small ? explainedValue(launch.outputRole, value) : null,
                launch.context,
                launch.grammar
              ));
      return void send({
        id,
        result: {
          ...(issues.length ? { isError: true } : {}),
          content: [{ type: 'text', text: rejection?.reply ?? reply }],
        },
      });
    };
    // A later call is audited too: the first accepted output stays the output, but the final checker reads the
    // files as the session leaves them, so a change that breaks the audit is reported while it can be fixed.
    if (sourceAuditEnabled && !issues.length) {
      if (inspecting)
        return finish({
          issue: { path: 'files', rule: 'source_audit_busy' },
          reply: 'Wait for the pending submit tool response.',
        });
      inspecting = true;
      void import('./verification-submit-audit.ts')
        .then(async ({ sourceAuditReply, submittedSourceFindings }) => {
          // CH-55352: the evidence limits are the ones this execution's capture applies.
          const findings = await submittedSourceFindings(directory, prepared.request.task.profile?.computation?.limits);
          return findings.length ? sourceAuditReply(findings) : null;
        })
        // An audit that cannot run does not hold the submission back: the final checker audits it in any case.
        .catch(() => null)
        // The verdict is recorded even if the harness has already closed the tool: `finish` then sends no reply.
        .then((reply) => {
          inspecting = false;
          finish(reply === null ? undefined : { issue: { path: 'files', rule: 'verify_source_audit' }, reply });
        });
      return;
    }
    if (!displayRepairEnabled || issues.length || existsSync(outputFile)) return finish();
    if (inspecting)
      return finish({
        issue: { path: 'source', rule: 'statement_check_busy' },
        reply: 'Wait for the pending submit tool response.',
      });
    inspecting = true;
    void import('./statement-check.ts')
      .then(async ({ checkStatementSubmission }) => {
        const rejection = await checkStatementSubmission(directory, value, closed.signal, displayRepairIssued);
        if (!closed.signal.aborted) finish(rejection ?? undefined);
      })
      .catch(() => {
        if (!closed.signal.aborted)
          send({ id, error: { code: -32603, message: 'Could not retain the local statement submission.' } });
      })
      .finally(() => {
        inspecting = false;
      });
    return;
  }
  // Notifications need no answer; any other request is refused.
  if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } });
});
