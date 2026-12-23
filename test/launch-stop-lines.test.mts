// #164: a command that stops prints its next step as the last line: the run index's stops and verification's
// unusable phases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  busyJournalStep,
  indexStopLine,
  journalRecoveryLine,
  journalSizeLine,
  journalWaitLine,
  LOCAL_RECORDS_HELP,
  newerRecordsLine,
} from '../src/launch/commands.ts';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NoveltyIndexError } from '../src/launch/novelty-index.ts';
import { closeUnusablePhase } from '../src/launch/verification-command.ts';

test('a run-index stop ends with what to do', () => {
  assert.equal(
    indexStopLine(new NoveltyIndexError('busy'), 'ch', 'verify CH-40'),
    'Another command is updating the run index. Let it finish, then run ch verify CH-40 again.'
  );
  assert.equal(
    indexStopLine(new NoveltyIndexError('corrupt'), 'ch', 'publish'),
    'The run index cannot be read. Run ch sync to rebuild it from the service.'
  );
  assert.match(
    indexStopLine(new NoveltyIndexError('unsafe'), 'coldharvest', 'novelty CH-3'),
    /not a private local file or directory\. Check that the run index files .+ private to it .+, then run coldharvest novelty CH-3 again\.$/
  );
});

test('a verification phase with no usable output says why, what was saved, then the next step last', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-stop-lines-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const run = async (result: object, aborted = false) => {
    const lines: string[] = [];
    const controller = new AbortController();
    if (aborted) controller.abort();
    const ui = {
      async line(text: string) {
        lines.push(text);
      },
      async path(location: string, label: string) {
        lines.push(`${label} ${location}`);
      },
    };
    const options = { ui, signal: controller.signal, commandName: 'ch', retryCommand: 'verify CH-40 --yes' };
    await closeUnusablePhase(directory, 'estimate', result as never, options as never, 'No usable estimate.').catch(
      (error: Error) => lines.push(`threw ${error.name}`)
    );
    return lines;
  };
  const receipt = (spendMicrousd: number | null) => ({ receipt: { spendMicrousd } });
  assert.deepEqual(await run(receipt(40)), [
    'No usable estimate.',
    'The phase receipt is saved. Run ch verify CH-40 --yes again to start a new check.',
  ]);
  assert.deepEqual(await run(receipt(null)), [
    'No usable estimate.',
    'Provider spend is unavailable. The pending verification is saved.',
    `Saved verification: ${directory}`,
    'Run ch verify CH-40 --yes again to reconcile it.',
  ]);
  assert.deepEqual(await run({ ...receipt(40), interrupted: true, unsent: [] }), [
    'No usable estimate.',
    'Interrupted phase evidence is saved.',
    `Saved verification: ${directory}`,
    'Run ch verify CH-40 --yes again to continue it.',
  ]);
  assert.deepEqual(await run({ ...receipt(0), interrupted: true }), [
    'No usable estimate.',
    'This older interrupted phase has no confirmed retry.',
    `Saved verification: ${directory}`,
    'Run ch verify CH-40 in a terminal, without --yes, to set it aside and start a new check.',
  ]);
  // A cancelled command says no reason and no step here: verify's cancellation line names the next step.
  assert.deepEqual(await run(receipt(40), true), [
    'Interrupted phase evidence is saved.',
    `Saved verification: ${directory}`,
    'threw AbortError',
  ]);
});

test('a busy journal ends with resume once a start may have reached the service, else the same command', () => {
  assert.match(
    busyJournalStep('ch', true),
    /Otherwise let it finish, then run ch resume to reconcile retained work\.$/
  );
  assert.match(busyJournalStep('ch', false), /Otherwise let it finish, then run the same command again\.$/);
  // A picked candidate that `go` handed off is started by its run, not another search.
  assert.match(
    busyJournalStep('ch', false, 7),
    /then run ch run CH-7 in the directory where its results folder should be made\.$/
  );
  assert.match(busyJournalStep('ch', true, 7), /then run ch resume to reconcile retained work\.$/);
  for (const attempted of [true, false])
    assert.ok(
      busyJournalStep('ch', attempted).startsWith(`If no other ch command is running, see ${LOCAL_RECORDS_HELP} `)
    );
});

test('0.1.25: records a newer ColdHarvest wrote ask for an update; an interrupted save is one plain line', () => {
  // The owner's wording, for an npm install of the release build.
  assert.equal(
    newerRecordsLine({ kind: 'release' }, 'ch'),
    "This machine's ColdHarvest records were written by a newer version of ch. Update with `npm i -g coldharvest@latest`, then run this again."
  );
  assert.match(
    newerRecordsLine({ kind: 'release' }, 'coldharvest', true),
    /newer version of coldharvest\. Install the latest standalone archive from https:\/\/github\.com\/cozuya\/coldharvest-client\/releases\/latest, then run this again\.$/
  );
  assert.match(newerRecordsLine({ kind: 'development' }, 'ch'), /newer ColdHarvest build\. Rebuild this checkout/);
  // A start that may already have reached the service is continued, never started again.
  assert.match(
    newerRecordsLine({ kind: 'release' }, 'ch', false, { command: 'ch resume --slot 2', resume: true }),
    /Update with `npm i -g coldharvest@latest`, then run `ch resume --slot 2` to continue this attempt\.$/
  );
  // After `go --choose` handed off its pick, that run, not a new search.
  assert.match(
    newerRecordsLine({ kind: 'release' }, 'ch', false, { command: 'ch run CH-7', resume: false }),
    /, then run `ch run CH-7` to start the problem you chose\.$/
  );
  for (const line of [
    newerRecordsLine({ kind: 'release' }, 'ch'),
    journalRecoveryLine('finished'),
    journalRecoveryLine('set_aside'),
    journalWaitLine,
  ])
    assert.doesNotMatch(line, /corrupt|journal|docs\//i);
  // 0.1.29: parallel slots on one account wait their turn to save, with one quiet line.
  assert.equal(journalWaitLine, 'Waiting for another ColdHarvest command to finish saving this account’s records…');
  assert.match(journalRecoveryLine('finished'), /that save has now been finished\.$/);
  assert.match(journalRecoveryLine('set_aside'), /set aside and the last complete records are used\.$/);
  // 0.1.30: a save that leaves the records past 48 MB says so once, with the size, the limit and the page.
  assert.equal(
    journalSizeLine(50.4 * 1024 * 1024),
    `This account's ColdHarvest records on this machine are getting full (50 MB of 64 MB; saving stops at 64 MB). What to do: ${LOCAL_RECORDS_HELP}`
  );
  assert.doesNotMatch(journalSizeLine(49 * 1024 * 1024), /journal|corrupt|damaged/i);
  // The user-facing page ships in the public repository, where every recovery line points.
  assert.equal(LOCAL_RECORDS_HELP, 'https://github.com/cozuya/coldharvest-client/blob/main/docs/local-records.md');
});
