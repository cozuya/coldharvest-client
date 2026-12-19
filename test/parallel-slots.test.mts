import assert from 'node:assert/strict';
import { test } from 'node:test';
import { busyJournalStep, retainedOnlyRecovery } from '../src/launch/commands.ts';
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

test('receipt-only recovery never directs a named attempt to an unqualified command', () => {
  for (const exportToLinux of [false, true]) {
    const open = retainedOnlyRecovery('ch', ' --slot 12', false, exportToLinux);
    assert.match(open.line, /ch close --slot 12/);
    assert.match(open.line, /ch resume --slot 12/);
    assert.doesNotMatch(open.line, /sync/);
    assert.equal(open.next, null);
    const ended = retainedOnlyRecovery('ch', ' --slot 12', true, exportToLinux);
    assert.match(ended.line, /attempt has ended/);
    assert.doesNotMatch(ended.line, /sync|close|resume/);
    assert.equal(ended.next, null);
  }
  assert.deepEqual(retainedOnlyRecovery('ch', '', false, true), {
    line: 'Use ch sync --path <directory> to export available results to Linux, or ch close to discard the open attempt.',
    next: null,
  });
});

test('a busy journal preserves the named lane when reconciling an attempted start', () => {
  assert.match(busyJournalStep('ch', true, undefined, ' --slot 12'), /run ch resume --slot 12 to reconcile/);
});
