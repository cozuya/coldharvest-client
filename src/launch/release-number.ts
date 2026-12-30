// 0.1.34: release version numbers (`0.1.34`), as npm, the GitHub releases and the service's reply header name them.
export const releasePattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** Whether release `theirs` is newer than `ours`. A copy built as a prerelease of a version is older than it. */
export function newerRelease(theirs: string | null | undefined, ours: string): boolean {
  const newest = releasePattern.exec(theirs ?? '');
  const [core = '', prerelease] = ours.split('+')[0]!.split(/-(.*)/s);
  const own = releasePattern.exec(core);
  if (!newest || !own) return false;
  for (let i = 1; i <= 3; i++) if (newest[i] !== own[i]) return Number(newest[i]) > Number(own[i]);
  return Boolean(prerelease);
}
