import { test } from 'node:test';
import assert from 'node:assert/strict';
import { researchCompactFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { publicNativeControl, hasSettledNativeControl } from '../src/providers/native-control.ts';
import { classifyFailure } from '../src/providers/types.ts';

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
