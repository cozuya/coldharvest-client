import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attemptRetry,
  busyJournalStep,
  indexStopLine,
  retainedOnlyRecovery,
  syncRetry,
} from '../src/launch/commands.ts';
import { NoveltyIndexError } from '../src/launch/novelty-index.ts';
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
  for (const kind of ['close', 'resume']) {
    const unexpected = parseArguments([kind, '--slot', '12', 'CH-42']);
    assert.equal(unexpected.ok, false);
    assert.match(unexpected.message, /in the selected slot/);
  }
});

test('slot lookup uses the pinned contract and does not alter legacy lookup', () => {
  const primary = encodeLaunchMessage('latestWorkflow', {}, undefined);
  const other = encodeLaunchMessage('latestWorkflow', {}, undefined, { slot: '12' });
  assert.equal(primary.pathname, '/v2/workflows/latest');
  assert.equal(other.pathname, '/v2/workflows/latest?slot=12');
});

const attemptId = 'bce27397-fef8-41b9-8389-000000000001';

test('only sync with an explicit directory accepts a single full attempt ID and keeps it on retry', () => {
  for (const flags of [['--attempt', attemptId], ['--attempt=' + attemptId]]) {
    const args = ['sync', '--path', 'new folder', ...flags, '--relocate'];
    const command = { kind: 'sync', path: 'new folder', attemptId, relocate: true } as const;
    assert.deepEqual(parseArguments(args), { ok: true, command });
    const retry = syncRetry(command);
    assert.equal(retry, `sync --path 'new folder' --attempt ${attemptId} --relocate`);
    assert.ok(indexStopLine(new NoveltyIndexError('corrupt'), 'ch', retry).includes('ch ' + retry));
    assert.equal(parseArguments([...args, ...flags]).ok, false);
    assert.equal(parseArguments(['sync', ...flags]).ok, false);
    assert.equal(parseArguments(['resume', ...flags]).ok, false);
    assert.equal(parseArguments(['sync', '--path', ...flags]).ok, false);
  }
  for (const value of ['', 'CH-1', '2', attemptId.slice(0, 8), '--relocate'])
    assert.equal(parseArguments(['sync', '--path', 'here', '--attempt', value]).ok, false);
  assert.equal(parseArguments(['sync', '--path', 'here', '--attempt']).ok, false);
  const escaped = syncRetry({ kind: 'sync', path: '--copy', attemptId });
  assert.ok(indexStopLine(new NoveltyIndexError('corrupt'), 'ch', escaped).includes('ch ' + escaped));
});

test('receipt-only recovery never directs a named attempt to an unqualified command', () => {
  for (const exportToLinux of [false, true]) {
    const open = retainedOnlyRecovery('ch', ' --slot 12', false, exportToLinux, attemptId);
    assert.match(open.line, /ch close --slot 12/);
    assert.match(open.line, /ch resume --slot 12/);
    assert.doesNotMatch(open.line, /sync/);
    assert.equal(open.next, null);
    const ended = retainedOnlyRecovery('ch', ' --slot 12', true, exportToLinux, attemptId);
    assert.match(ended.line, /attempt has ended/);
    assert.doesNotMatch(ended.line, /close|resume/);
    assert.ok(ended.line.includes('ch sync --path <directory> --attempt ' + attemptId));
    assert.equal(ended.next, null);
  }
  assert.deepEqual(retainedOnlyRecovery('ch', '', false, true, attemptId), {
    line: 'Use ch sync --path <directory> to export available results to Linux, or ch close to discard the open attempt.',
    next: null,
  });
});

test('a busy journal preserves the named lane when reconciling an attempted start', () => {
  assert.match(busyJournalStep('ch', true, undefined, ' --slot 12'), /run ch resume --slot 12 to reconcile/);
});

test('preview, confirmation and connection retries preserve the selected slot without exposing the hint', () => {
  const run = {
    kind: 'run',
    target: 42,
    fresh: true,
    providers: ['openai'],
    slot: 12,
    hint: { text: 'secret suggestion', file: 'local-path.txt' },
  } as const;
  assert.equal(
    attemptRetry(run),
    'run 42 --slot 12 --fresh --provider openai with the same --hint/--hint-file options'
  );
  const confirmed = 'run 42 --slot 12 --fresh --yes --provider openai with the same --hint/--hint-file options';
  assert.equal(attemptRetry(run, true), confirmed);
  assert.equal(attemptRetry({ ...run, yes: true }), confirmed);
  for (const kind of ['close', 'resume'] as const) {
    assert.equal(attemptRetry({ kind, slot: 12 }), kind + ' --slot 12');
    assert.equal(attemptRetry({ kind }), kind);
  }
  assert.equal(attemptRetry({ kind: 'resume', slot: 12, now: true }), 'resume --slot 12 --now');
  assert.equal(attemptRetry({ kind: 'run', target: 42, fresh: false }), 'run 42');
  const again = attemptRetry({ kind: 'close', slot: 12 });
  assert.doesNotMatch(indexStopLine(new NoveltyIndexError('corrupt'), 'ch', again, ' --slot 12'), /sync/);
  assert.match(indexStopLine(new NoveltyIndexError('busy'), 'ch', again, ' --slot 12'), /ch close --slot 12/);
});

test('sync retries retain the exact directory and relocation choice, including on index errors', () => {
  assert.equal(syncRetry({ kind: 'sync', path: null }), 'sync');
  for (const path of ['a\tb', 'a\nb', 'a\u200bb']) {
    assert.equal(syncRetry({ kind: 'sync', path }), 'sync --path <recorded-directory>');
    const exact = syncRetry({ kind: 'sync', path, attemptId, relocate: true });
    assert.equal(exact, `sync --path <recorded-directory> --attempt ${attemptId} --relocate`);
    assert.ok(indexStopLine(new NoveltyIndexError('corrupt'), 'ch', exact).includes('ch ' + exact));
  }
  const retry = syncRetry({ kind: 'sync', path: 'results slot 12', relocate: true });
  assert.equal(retry, "sync --path 'results slot 12' --relocate");
  for (const reason of ['corrupt', 'busy'] as const)
    assert.ok(indexStopLine(new NoveltyIndexError(reason), 'ch', retry).includes('ch ' + retry));
});
