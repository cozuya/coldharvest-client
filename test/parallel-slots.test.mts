import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attemptRetry,
  busyJournalStep,
  indexStopLine,
  openAttemptLines,
  retainedOnlyRecovery,
  slotRefusedLine,
  syncRetry,
} from '../src/launch/commands.ts';
import { endLine, goAgainText, settledLine } from '../src/launch/ends.ts';
import { NoveltyIndexError } from '../src/launch/novelty-index.ts';
import { parseArguments } from '../src/args.ts';
import { encodeLaunchMessage } from '../src/launch/service.ts';

test('only go, run, resume and close accept explicitly numbered owner slots', () => {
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
  for (const kind of ['check', 'sync', 'verify', 'novelty', 'publish'])
    assert.equal(parseArguments([kind, '--slot=2']).ok, false);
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

test('go-v2.78: go takes --slot as run does, beside every other go option', () => {
  assert.deepEqual(
    parseArguments([
      'go',
      'results',
      '--slot',
      '3',
      '--choose',
      '--work-type',
      'exact-value',
      '--field',
      'mathematics',
      '--subfield',
      'mathematics.combinatorics',
      '--provider',
      'openai',
      '--yes',
    ]),
    {
      ok: true,
      command: {
        kind: 'go',
        path: 'results',
        workTypes: ['exact-value'],
        fields: ['mathematics'],
        subfields: ['mathematics.combinatorics'],
        choose: true,
        yes: true,
        providers: ['openai'],
        slot: 3,
      },
    }
  );
  assert.deepEqual(parseArguments(['go', '--slot=32', '--json']), {
    ok: true,
    command: { kind: 'go', path: null, json: true, slot: 32 },
  });
  assert.deepEqual(parseArguments(['go']), { ok: true, command: { kind: 'go', path: null } });
  // The same bounds and errors as run.
  for (const value of ['0', '1', '33', '02', '2.5', '1e1', '']) {
    const go = parseArguments(['go', '--slot=' + value]);
    const run = parseArguments(['run', 'CH-1', '--slot=' + value]);
    assert.equal(go.ok, false, value);
    assert.equal(go.ok === false && go.message, run.ok === false && run.message);
    assert.equal(go.ok === false && go.message, '--slot needs an integer from 2 to 32. Omit it for the default slot.');
  }
  const twice = parseArguments(['go', '--slot=2', '--slot=3']);
  assert.equal(twice.ok === false && twice.message, 'The go command accepts --slot only once.');
  const missing = parseArguments(['go', '--slot']);
  assert.equal(missing.ok, false);
});

test('go-v2.78: a start refused because an attempt is open says it may be elsewhere, and offers close last', () => {
  const owner = openAttemptLines('ch', undefined, null, true, true);
  assert.deepEqual(owner, [
    'An attempt is already open, and it may be running on another machine.',
    'If your account can use numbered slots, add --slot 2 to start another beside it.',
    'Run ch resume to continue that attempt here. ch close discards it, including any work running elsewhere.',
  ]);
  // A guest (or an account that may not use slots) is offered none.
  assert.deepEqual(openAttemptLines('ch', undefined, null, false, true), [owner[0], owner[2]]);
  // An attempt this machine did not start (or one it cannot tell) is continued where it was started.
  for (const here of [false, null])
    assert.equal(
      openAttemptLines('ch', undefined, null, true, here)[2],
      'Run ch resume on the machine that started it to continue it there. ch close discards it, including any work running elsewhere.'
    );
  // In a numbered slot, the attempt open there is named, and the next slot is offered in its place.
  assert.deepEqual(openAttemptLines('coldharvest', 4, null, true, true), [
    'An attempt is already open in slot 4, and it may be running on another machine.',
    'If your account can use numbered slots, use --slot 5 instead to start another beside it.',
    'Run coldharvest resume --slot 4 to continue that attempt here. coldharvest close --slot 4 discards it, including any work running elsewhere.',
  ]);
  // No slot past the last is offered.
  const last = openAttemptLines('ch', 32, null, true, true);
  assert.equal(last.length, 2);
  assert.doesNotMatch(last.join('\n'), /--slot 33/);
  // A paused attempt says why.
  assert.equal(
    openAttemptLines('ch', 2, 'a provider usage limit was reached.', true, false)[0],
    'An attempt is already open in slot 2. It is paused: a provider usage limit was reached.'
  );
  // close is never the first way on.
  for (const lines of [owner, last, openAttemptLines('ch', undefined, null, false, false)]) {
    assert.doesNotMatch(lines.slice(0, -1).join('\n'), /close/);
    assert.ok(lines.at(-1)!.indexOf('resume') < lines.at(-1)!.indexOf('close'));
  }
  assert.equal(
    slotRefusedLine(2),
    "Slot 2 isn't available to this account on this service. Nothing was started. Run it again without --slot."
  );
  assert.equal(
    slotRefusedLine(3),
    "Slot 3 isn't available to this account on this service. Nothing was started. Run it again without --slot or with a lower slot."
  );
});

test('go-v2.78: a GO in a slot is named again in it wherever its end says to run go', () => {
  const ended = (closeReason: string) => ({ command: 'go', status: 'completed', closeReason }) as const;
  assert.match(
    endLine(ended('inventory_exhausted'), 'ch', false, 'ch go --slot 2', ' --slot 2'),
    /then run `ch go --slot 2` again\.$/
  );
  assert.match(
    endLine(ended('inventory_work_types'), 'ch', false, undefined, ' --slot 2'),
    /\(or `ch go --slot 2 --work-type open_problem`\), then run `ch go --slot 2` again\.$/
  );
  assert.match(
    endLine(ended('inventory_unreadable'), 'ch', false, undefined, ' --slot 2'),
    /Try `ch go --slot 2` again later\.$/
  );
  assert.match(
    endLine(ended('inventory_exhausted'), 'ch', true, undefined, ' --slot 2'),
    /Run `ch go --slot 2` with a wider selection\.$/
  );
  assert.equal(goAgainText('ch', true, undefined, ' --slot 3'), '`ch go --slot 3` with the same selection');
  assert.equal(goAgainText('ch', false, undefined, ' --slot 3'), '`ch go --slot 3`');
  const known = { title: 'A paper', url: 'https://example.org/p', locator: 'Theorem 1' } as never;
  assert.match(
    settledLine(12, known, 'ch', false, undefined, false, ' --slot 2'),
    /run `ch go --slot 2` again for another pick\.$/
  );
  // Without a slot nothing changes.
  assert.match(endLine(ended('inventory_exhausted'), 'ch'), /then run `ch go` again\.$/);
  assert.match(settledLine(12, known, 'ch'), /run `ch go` again for another pick\.$/);
});
