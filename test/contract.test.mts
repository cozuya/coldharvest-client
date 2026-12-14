import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOTSTRAP_REQUEST_BODY,
  BOOTSTRAP_ROUTE,
  bootstrapRequestSchema,
  bootstrapResponseSchema,
  errorEnvelopeSchema,
} from '../src/contract.ts';

test('the bootstrap request is exactly an empty JSON object on the fixed route', () => {
  assert.deepEqual(BOOTSTRAP_ROUTE, { method: 'POST', path: '/v1/target-requests' });
  assert.equal(JSON.stringify(BOOTSTRAP_REQUEST_BODY), '{}');
  assert.equal(bootstrapRequestSchema.safeParse({}).success, true);
  for (const extra of [{ path: '/tmp/x' }, { userId: 'dev' }, { version: '0.0.0' }]) {
    assert.equal(bootstrapRequestSchema.safeParse(extra).success, false, JSON.stringify(extra));
  }
});

test('only the exact pong sentinel is a successful response', () => {
  assert.deepEqual(bootstrapResponseSchema.parse({ kind: 'pong' }), { kind: 'pong' });
  for (const reply of [
    { kind: 'Pong' },
    { kind: 'pong', extra: true },
    { kind: 'existing_target', targetId: 'CH-1' },
    { kind: 'scout_task' },
    {},
    [],
    'pong',
    null,
  ]) {
    assert.equal(bootstrapResponseSchema.safeParse(reply).success, false, JSON.stringify(reply));
  }
});

test('error envelopes are recognized without trusting unbounded fields', () => {
  const envelope = {
    error: { code: 'MONGO_UNAVAILABLE', message: 'Local MongoDB is unavailable.' },
    requestId: 'req-1',
  };
  assert.deepEqual(errorEnvelopeSchema.parse(envelope), envelope);
  assert.equal(errorEnvelopeSchema.safeParse({ error: { code: 'MONGO_UNAVAILABLE', message: 'x' } }).success, true);
  for (const bad of [
    { error: { code: 'lower', message: 'x' } },
    { error: { code: 'X'.repeat(65), message: 'x' } },
    { error: { code: 'A', message: 'x'.repeat(2001) } },
    { error: { code: 'A', message: 'x' }, requestId: '' },
    { error: 'MONGO_UNAVAILABLE' },
  ]) {
    assert.equal(errorEnvelopeSchema.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
  }
});
