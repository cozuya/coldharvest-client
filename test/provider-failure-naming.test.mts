// Issue 46 B01: provider failures are named for the operator without exposing returned text.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { contractRule, parseResearch, ProviderError, type ExecutionOutcome } from '../src/providers/types.ts';
import { LocalUi } from '../src/ui/local.ts';
import { ResearchUi } from '../src/ui/research.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import { z } from 'zod';

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const shared = await researchFixtures();
const novelty: any = shared.outputs.find((value) => value.kind === 'novelty');
const request = { task: { kind: 'target_resolution', problemVersionId: null, critiqueTarget: null } } as any;
const PRIVATE = 'PRIVATE_RETURNED_TEXT';

// Sanitized shape of the live rejected resolver output (issue 46): resolved, a candidate, no catalog
// choice, two retrieved sources, and three alternatives.
function resolvedWithAlternatives() {
  return {
    kind: 'target_resolution',
    outcome: 'resolved',
    candidate: { ...shared.candidate, difficulty: null },
    catalogChoice: null,
    alternatives: ['primary reading', 'fixed-m version', 'quantitative version'].map((summary) => ({
      summary: `${summary} ${PRIVATE}`,
      distinction: `${PRIVATE} distinction`,
    })),
    note: null,
    retrieval: { ...novelty.retrieval, sources: novelty.retrieval.sources.slice(0, 2) },
  };
}

function invalidOutput(run: () => unknown): ProviderError {
  try {
    run();
  } catch (error) {
    assert(error instanceof ProviderError);
    assert.equal(error.kind, 'invalid_output');
    return error;
  }
  assert.fail('expected invalid_output');
}

test('an invalid resolver output names the failed contract rule', () => {
  assert(novelty.retrieval.sources.length >= 1);
  const error = invalidOutput(() => parseResearch(request, { result: resolvedWithAlternatives(), files: [] }));
  assert.equal(error.detail, 'A resolved target has no open alternatives.');
  assert(!error.message.includes(PRIVATE));
});

test('a source without an http(s) scheme is named, not echoed', () => {
  const result: any = resolvedWithAlternatives();
  result.alternatives = [];
  result.candidate = {
    ...result.candidate,
    sources: result.candidate.sources.map((source: any) => ({ ...source, url: `${PRIVATE}.example/paper` })),
  };
  const error = invalidOutput(() => parseResearch(request, { result, files: [] }));
  assert.equal(error.detail, 'a source URL is not an absolute http(s) URL');
});

test('shape failures name the schema path and issue code, never returned keys or values', () => {
  const unknownKey: any = { ...resolvedWithAlternatives(), alternatives: [], [PRIVATE]: PRIVATE };
  const keyError = invalidOutput(() => parseResearch(request, { result: unknownKey, files: [] }));
  assert.equal(keyError.detail, 'result: unrecognized keys');
  const wrongType: any = { ...resolvedWithAlternatives(), alternatives: [], note: 7 };
  assert.equal(
    invalidOutput(() => parseResearch(request, { result: wrongType, files: [] })).detail,
    'result.note: invalid type (expected string)'
  );
  assert.equal(
    invalidOutput(() => parseResearch(request, { result: { ...novelty }, files: [] })).detail,
    'the returned result kind does not match the task'
  );
  // Refinements declared without a message never hide the failing location (issue 46 B01-R1 P3).
  const dated: any = { ...resolvedWithAlternatives(), alternatives: [] };
  dated.retrieval = {
    ...dated.retrieval,
    sources: dated.retrieval.sources.map((source: any) => ({ ...source, retrievedAt: '2026-11-06' })),
  };
  assert.equal(
    invalidOutput(() => parseResearch(request, { result: dated, files: [] })).detail,
    'result.retrieval.sources[0].retrievedAt: invalid format'
  );
  const unnamed = z.strictObject({ count: z.number().refine((value) => value > 0) }).safeParse({ count: -1 });
  assert(!unnamed.success);
  assert.equal(contractRule(unnamed.error), 'count: failed a contract refinement');
  const field = z
    .strictObject({ note: z.string().refine(() => false, 'Expected visible, well-formed text.') })
    .safeParse({ note: PRIVATE });
  assert(!field.success);
  assert.equal(contractRule(field.error), 'note: Expected visible, well-formed text.');
  // Unvalidated record keys are reduced to a placeholder.
  const record = z.record(z.string(), z.number()).safeParse({ [`${PRIVATE} key`]: 'x' });
  assert(!record.success);
  assert.equal(contractRule(record.error), '.?: invalid type (expected number)');
});

function terminal() {
  let output = '';
  return {
    read: () => output.replace(ANSI, '').replaceAll('\r', '').replace(/\s+/g, ' '),
    stream: { isTTY: false, columns: 200, rows: 40, write: (text: string) => (output += text) },
  };
}
async function received(outcome: Partial<ExecutionOutcome>) {
  const t = terminal();
  const ui = new LocalUi({
    invocationCwd: '/tmp',
    commandName: 'ch',
    version: 'test',
    profile: LOCAL_DEVELOPMENT,
    env: {},
    stdout: t.stream,
    stderr: t.stream,
  } as any);
  const task = shared.workflow.tasks[0]!;
  const view = new ResearchUi(ui);
  try {
    await view.task(task);
    await view.received(task, {
      identity: {
        executionId: 'private-execution',
        taskId: task.id,
        requestedModel: task.model.modelId,
        requestedEffort: task.model.effort,
        effectiveModel: task.model.modelId,
        effectiveEffort: 'low',
        sessionId: 'PRIVATE_SESSION',
        requestId: 'PRIVATE_REQUEST',
      },
      state: 'interrupted',
      failure: null,
      research: null,
      observedTools: [],
      usage: null,
      directory: '/PRIVATE_DIRECTORY',
      ...outcome,
    } as ExecutionOutcome);
  } finally {
    await ui.close();
  }
  return t.read();
}

test('a policy rejection tells the operator the provider rejected it and it is not repeated', async () => {
  const output = await received({ failure: 'refusal' });
  assert.match(output, /stopped \(provider policy rejection\)/);
  assert.match(output, /rejected the request under its usage or content policy\. This attempt will not be repeated\./);
  assert(!/transport|network/.test(output));
  assert(!/PRIVATE_/.test(output));
});

test('an invalid output names the failed contract rule and keeps the output private', async () => {
  const output = await received({
    failure: 'invalid_output',
    state: 'returned',
    detail: 'A resolved target has no open alternatives.',
  });
  assert.match(output, /stopped \(invalid output\)/);
  assert.match(
    output,
    /the returned output failed a contract check: A resolved target has no open alternatives\. The output stays private/
  );
  assert(!/PRIVATE_/.test(output));
  // Without a recorded rule (older receipts) the earlier wording stands alone.
  const legacy = await received({ failure: 'invalid_output', state: 'returned' });
  assert(!/contract check/.test(legacy));
});
