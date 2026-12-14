// Pure terminal fixture: no credentials, HTTP or provider execution.
import { researchFixtures } from '@coldharvest/contracts/go-v1/fixtures';
import { LocalUi } from '../../src/ui/local.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';
import { withInterrupt } from '../../src/interrupt.ts';
const ui = new LocalUi({
  invocationCwd: process.cwd(),
  commandName: 'ch',
  version: 'test',
  profile: LOCAL_DEVELOPMENT,
  env: process.env,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
});
const task = (await researchFixtures()).workflow.tasks[0]!;
try {
  await ui.plan([
    { ...task.model, provider: 'openai' },
    { ...task.model, provider: 'anthropic' },
  ]);
  await ui.task(task);
  if (process.argv[2] === 'short') {
    await ui.task({ ...task, model: { ...task.model, provider: 'anthropic' } });
    for (const direction of ['upload', 'download'] as const)
      await ui.progress({ artifactId: 'synthetic', direction, bytes: 200, total: 500, complete: false });
    await ui.activity(task, { kind: 'activity', activity: 'retrieval', toolCalls: 1 });
    await ui.line('SHORT_READY');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await ui.line('SHORT_DONE');
  } else if (process.argv[2]?.startsWith('abandon')) {
    try {
      const result = await ui.abandonUnknown({ ...task, kind: 'solve' }, new AbortController().signal);
      await ui.line(`ABANDON:${result}`);
    } catch {
      await ui.line('ABANDON:cancelled');
    }
  } else if (process.argv[2] === 'interrupt') {
    process.exitCode = await withInterrupt(async (signal) => {
      try {
        await ui.request(
          'WAITING_FOR_INTERRUPT',
          'done',
          () =>
            new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              // Keep this synthetic request alive; StatusBoard itself has no blocking timer.
              const hold = setInterval(() => {}, 1000);
              signal.addEventListener('abort', () => clearInterval(hold), { once: true });
            })
        );
        return 0;
      } catch {
        return signal.aborted ? 130 : 1;
      }
    });
  } else {
    const result = await ui.continueSearch(new AbortController().signal);
    await ui.line(`CHOICE:${result ? 'continue' : 'stop'}`);
  }
} finally {
  await ui.close();
}
