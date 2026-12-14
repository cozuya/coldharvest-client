// GO-10P results-path resolution. A supplied path is resolved against the directory the user invoked
// ColdHarvest from (captured once at startup), never the package installation directory. This
// milestone only displays the result: it creates no directory, `.ch` manifest, or run record.
import path from 'node:path';

export function resolveResultsPath(invocationCwd: string, supplied: string): string {
  if (!path.isAbsolute(invocationCwd)) throw new Error('The invocation directory must be an absolute path.');
  if (!supplied.length) throw new Error('A supplied results path must not be empty.');
  return path.resolve(invocationCwd, supplied);
}
