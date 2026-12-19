import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArguments } from '../src/args.ts';
import { encodeLaunchMessage } from '../src/launch/service.ts';

test('only run, resume and close accept explicitly numbered owner slots', () => {
  assert.deepEqual(parseArguments(['run', 'CH-42', '--slot', '12']), {
    ok: true,
    command: { kind: 'run', problem: { kind: 'number', problemNo: 42 }, fresh: false, slot: 12 },
  });
  assert.deepEqual(parseArguments(['resume', '--slot=12', '--now']), {
    ok: true,
    command: { kind: 'resume', slot: 12, now: true },
  });
  assert.deepEqual(parseArguments(['close', '--slot', '12']), { ok: true, command: { kind: 'close', slot: 12 } });
  assert.deepEqual(parseArguments(['resume']), { ok: true, command: { kind: 'resume' } });
  for (const value of ['0', '1', '33', '02', '2.5', '1e1', '']) {
    assert.equal(parseArguments(['resume', '--slot=' + value]).ok, false);
  }
  assert.equal(parseArguments(['resume', '--slot=2', '--slot=3']).ok, false);
  assert.equal(parseArguments(['go', '--slot=2']).ok, false);
});

test('slot lookup uses the pinned contract and does not alter legacy lookup', () => {
  const primary = encodeLaunchMessage('latestWorkflow', {}, undefined);
  const other = encodeLaunchMessage('latestWorkflow', {}, undefined, { slot: '12' });
  assert.equal(primary.pathname, '/v2/workflows/latest');
  assert.equal(other.pathname, '/v2/workflows/latest?slot=12');
});
