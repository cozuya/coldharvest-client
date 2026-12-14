// Source-only real terminal fixture. No service, account or provider is constructed.
import { LocalUi } from '../../src/ui/local.ts';
import { LOCAL_DEVELOPMENT } from '../../src/profile.ts';
const ui = new LocalUi({
  invocationCwd: process.cwd(),
  commandName: 'ch',
  version: '0.0.0-dev.0',
  profile: LOCAL_DEVELOPMENT,
  env: process.env,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
});
const result = await ui.continueSearch(new AbortController().signal);
process.stdout.write(`CHOICE:${result ? 'continue' : 'stop'}\n`);
