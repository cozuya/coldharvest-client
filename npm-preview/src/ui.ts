import { intro, note, outro } from '@clack/prompts';
import type { Inspection } from './inspect.ts';

function display(value: string | number | undefined): string {
  if (value === undefined || value === '') return 'not recorded';
  return (
    String(value)
      .slice(0, 400)
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`) +
    (String(value).length > 400 ? '… [truncated]' : '')
  );
}

export function render(result: Inspection, terminal: boolean): void {
  const lines: string[] = [];
  if (result.summary) {
    const summary = result.summary;
    lines.push(
      `Problem: ${display(summary.problemNo)}`,
      `Title: ${display(summary.title)}`,
      `Run status: ${display(summary.status)}`,
      `Scientific outcome: ${display(summary.scientificOutcome)}`,
      'Recorded stages:'
    );
    if (!summary.stages?.length) lines.push('  none recorded');
    for (const stage of summary.stages ?? []) lines.push(`  ${display(stage.role)}: ${display(stage.state)}`);
  }
  lines.push(...result.issues);
  for (const file of result.files) {
    if (file.status !== 'ok') lines.push(`${file.status.toUpperCase()}: ${display(JSON.stringify(file.name))}`);
  }
  const passed = result.files.filter((file) => file.status === 'ok').length;
  lines.push(`SHA-256: ${passed}/${result.files.length} listed files matched.`);
  const outcome =
    result.exitCode === 0
      ? 'Integrity check passed.'
      : result.exitCode === 1
        ? 'Integrity check failed.'
        : 'Inspection incomplete: invalid or unavailable input.';
  lines.push('Checksums compare local bytes only; they do not certify scientific results or archive completeness.');
  if (terminal) {
    intro('ColdHarvest — offline export inspector (prerelease)');
    note(lines.join('\n'), 'Export inspection');
    outro(outcome);
  } else {
    process.stdout.write(`${lines.join('\n')}\n${outcome}\n`);
  }
}
