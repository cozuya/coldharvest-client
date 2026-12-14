#!/usr/bin/env node
import fs from 'node:fs';
import { inspect } from './inspect.ts';
import { render } from './ui.ts';

const help = `ColdHarvest — offline export inspector (prerelease)

Usage:
  coldharvest inspect <directory>
  coldharvest --help
  coldharvest --version

Read an extracted run-data export's run-summary.json and validate SHA256SUMS.
Reads local files only. No login, API keys, backend, provider calls or uploads.
Exit codes: 0 = checksums match; 1 = listed file failed; 2 = invalid input/usage.
An absent summary is allowed. SHA256SUMS is required.
`;

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) {
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(`${manifest.version}\n`);
  } else if (!args.length || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) {
    process.stdout.write(help);
  } else if (args.length === 2 && args[0] === 'inspect' && args[1] && !args[1].startsWith('-')) {
    const result = inspect(args[1]);
    render(
      result,
      Boolean(process.stdout.isTTY && process.stdout.columns >= 40 && !process.env.CI && process.env.TERM !== 'dumb')
    );
    process.exitCode = result.exitCode;
  } else {
    process.stderr.write(`Invalid arguments.\n${help}`);
    process.exitCode = 2;
  }
} catch {
  process.stderr.write('ColdHarvest could not complete the inspection.\n');
  process.exitCode = 2;
}
