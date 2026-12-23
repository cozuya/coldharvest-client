import { test } from 'node:test';
import assert from 'node:assert/strict';
import { researchCompactFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { publicNativeControl, hasSettledNativeControl } from '../src/providers/native-control.ts';
import { classifyFailure, isOutputCap } from '../src/providers/types.ts';

const message = 'Incomplete response returned, reason: max_output_tokens';
test('provider output exhaustion matches the exact error field, never research or tool text', () => {
  for (const value of [
    message,
    { message },
    { error: { message } },
    { errors: [message] },
    { code: 'max_output_tokens' },
  ])
    assert.equal(classifyFailure(value), 'output_limit');
  for (const value of [
    { result: message },
    { structured_output: { result: { publicSummary: message } } },
    { output: message },
    { tool_result: message },
    { message: 'Research quoted: ' + message },
    { message: message + ' in a report' },
  ])
    assert.equal(classifyFailure(value), 'transport');
});

test('HB33: only the cap on one response’s output is the output cap, not every way a session runs out of room', () => {
  // The last is Claude Code’s own frame, after its resumes.
  for (const value of [message, { message }, { code: 'max_output_tokens' }, { error: 'max_output_tokens' }])
    assert.equal(isOutputCap(value), true, JSON.stringify(value));
  for (const value of [
    { message: 'Out of room.', codexErrorInfo: 'contextWindowExceeded' },
    { message: 'Out of room.', codexErrorInfo: 'sessionBudgetExceeded' },
    { message: 'Prompt is too long for the model.' },
    { message: 'Research quoted: ' + message },
    { result: message },
    // A refusal said with the cap is a refusal.
    { error: 'max_output_tokens', message: 'synthetic usage policy refusal' },
  ])
    assert.equal(isOutputCap(value), false, JSON.stringify(value));
});

test('withheld native identifiers cannot settle a public receipt while original control bytes remain intact', async () => {
  const f = await researchCompactFixtures();
  const control = f.observation.profile!.control!;
  const original = structuredClone(control);
  const shown = publicNativeControl(control, (value) => value === control.terminal);
  assert.equal(shown.terminal, null);
  assert.deepEqual(control, original);
  assert.equal(
    hasSettledNativeControl(
      { ...f.observation.profile!, control: shown },
      {
        executionId: control.clientExecutionId,
        taskId: control.clientExecutionId,
        requestedModel: 'synthetic',
        requestedEffort: 'high',
        effectiveModel: null,
        effectiveEffort: null,
        sessionId: f.observation.providerSessionId,
        requestId: f.observation.providerRequestId,
      }
    ),
    false
  );
});
