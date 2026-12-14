import { confirm, intro, isCancel, log, note, outro, select, spinner } from '@clack/prompts';
import { setTimeout as sleep } from 'node:timers/promises';

// Design preview only: never reads credentials, contacts an API, or creates a run.
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('The UI preview needs an interactive terminal. It makes no provider or backend calls.');
  process.exitCode = 2;
} else {
  intro('ColdHarvest — SIMULATED UI PREVIEW');
  note('Fixture data only. No login, model calls, charges, files, or uploads.', 'Preview boundary');
  const scenario = await select({
    message: 'Choose a terminal scenario',
    options: [
      { value: 'candidate', label: 'Candidate survives review' },
      { value: 'partial', label: 'Partial result after the final round' },
      { value: 'error', label: 'Provider interrupted; progress preserved' },
    ],
  });
  if (isCancel(scenario)) {
    outro('Preview cancelled.');
    process.exitCode = 130;
  } else {
    const consent = await confirm({ message: 'Play this simulated interaction?', initialValue: true });
    if (isCancel(consent) || !consent) {
      outro('Preview cancelled.');
      process.exitCode = isCancel(consent) ? 130 : 0;
    } else {
      const s = spinner();
      s.start('Checking the recorded prior-work assessment [fixture]');
      await sleep(450);
      s.stop('Prior-work check passed [fixture].');
      log.info('Workspace: ~/research/ch-123-example [illustrative; not created]');
      s.start('Initial attempts — provider A: running; provider B: running [fixture]');
      await sleep(800);
      s.message('Initial attempts — provider A: returned; provider B: running [fixture]');
      await sleep(500);
      if (scenario === 'error') {
        s.stop('Provider B was interrupted [fixture].');
        log.warn('Progress is saved locally; no extra solve attempt is launched automatically.');
        outro('SIMULATED: paused. Resume from the workspace.');
      } else {
        s.stop('Both initial attempts returned [fixture].');
        s.start('Cross-review — checking the exact candidate revisions [fixture]');
        await sleep(700);
        s.stop(
          scenario === 'candidate' ? 'No blocking gap identified [fixture].' : 'A blocking gap remains [fixture].'
        );
        note(
          scenario === 'candidate'
            ? 'Candidate result produced.\nReview: no blocking gap identified.\nLean: not attempted.\nArchive: available [fixture].'
            : 'Partial result retained.\nFull target: unresolved.\nRemaining gap and next approaches are in HANDOFF.md [fixture].',
          'Run report [fixture]'
        );
        outro('SIMULATED: run closed. No research was actually performed.');
      }
    }
  }
}
