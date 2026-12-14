import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pauseReason } from '../src/workflow/go.ts';
import { ProviderError, capabilityError, withHarness } from '../src/providers/types.ts';
import { JournalError } from '../src/persistence/journal.ts';

test('native capability, legacy version and missing-binary stops pause precisely, not as network uncertainty', () => {
  for (const kind of ['unsupported_capability', 'unsupported_version', 'missing_binary'] as const)
    assert.equal(pauseReason(new ProviderError(kind), false), 'unsupported_capability');
  assert.equal(pauseReason(capabilityError('Codex', 'config control x', '0.163.0'), false), 'unsupported_capability');
  assert.equal(pauseReason(new ProviderError('authentication'), false), 'provider_auth');
  assert.equal(pauseReason(new ProviderError('storage'), false), 'local_storage');
  assert.equal(pauseReason(new JournalError('storage'), false), 'local_storage');
  assert.equal(pauseReason(new ProviderError('transport'), false), 'network_uncertain');
  assert.equal(pauseReason(new ProviderError('unsupported_capability'), true), 'participant_interrupted');
});

test('capability errors name the control and observed version once, without other content', () => {
  const error = capabilityError('Claude Code', 'init tool inventory', '2.1.312');
  assert.equal(error.kind, 'unsupported_capability');
  assert.equal(error.detail, 'Claude Code 2.1.312: missing or mismatched init tool inventory');
  assert.equal(
    error.message,
    'Provider execution stopped: unsupported_capability (Claude Code 2.1.312: missing or mismatched init tool inventory).'
  );
  assert.equal(withHarness(error, 'Claude Code', 'other'), error);
  const annotated = withHarness(new ProviderError('unsupported_capability', 'model catalog page'), 'Codex', null);
  assert.equal(
    (annotated as ProviderError).detail,
    'Codex version unavailable: missing or mismatched model catalog page'
  );
  const unrelated = new ProviderError('timeout');
  assert.equal(withHarness(unrelated, 'Codex', '0.165.0'), unrelated);
  assert.equal(new ProviderError('transport').message, 'Provider execution stopped: transport.');
});
