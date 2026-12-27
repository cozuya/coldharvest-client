#!/usr/bin/env node
import { EXIT } from './exit-codes.ts';
import { BUILD_PROFILE } from './profile.ts';
import { sanitizeTerminalText } from './text.ts';
import { windowsStartupMessage } from './windows.ts';

// The package's bin entry: the LOCAL DEVELOPMENT build, or a release build's compiled origin (see profile.ts).
try {
  if (process.platform === 'win32') {
    process.stderr.write(windowsStartupMessage(process.env.SystemRoot, BUILD_PROFILE.kind === 'release'));
    process.exitCode = EXIT.unsupportedPlatform;
  } else {
    const [{ run }, { processContext }] = await Promise.all([import('./app.ts'), import('./context.ts')]);
    const argv = process.argv.slice(2);
    // A version query skips probing PATH for the shortcut.
    const probe = !(argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v'));
    const context = await processContext(BUILD_PROFILE, { probeCommandName: probe });
    const { politeReader, readPublicLookup } = await import('./launch/novelty-http.ts');
    process.exitCode = await run(argv, context, { screenLookup: politeReader(readPublicLookup) });
  }
} catch (error: unknown) {
  // Never dump arbitrary provider/config objects into terminal diagnostics.
  const message = error instanceof Error ? sanitizeTerminalText(error.message) : 'ColdHarvest failed unexpectedly.';
  process.stderr.write(`${message}\n`);
  process.exitCode = EXIT.internal;
}
