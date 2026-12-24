import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';

/**
 * The person's own full name, as this computer has it: the system account's, and git's `user.name`. It is only looked
 * for in the pages of a paper they supply (`supplied-masks.ts`), and named to them before a check starts: never sent,
 * stored or logged.
 */

const execute = promisify(execFile);
/**
 * Those of two words or more: a single word may be a login name, or a word of any paper. What stands before a comma is
 * the last name (`Example, Jo`), or the whole one (`Jo Example, PhD`).
 */
export function fullNames(found: readonly string[], login: string): string[] {
  const names = found.flatMap((value) => {
    const name = value.trim().replace(/\s+/gu, ' ');
    const [, before, after] = /^([^,]+), ?([^,]+)$/u.exec(name) ?? [];
    return before ? [`${after} ${before}`, before] : [name];
  });
  return [...new Set(names)].filter(
    (name) =>
      name.split(' ').filter((word) => /\p{L}/u.test(word)).length >= 2 &&
      name.length <= 200 &&
      name.toLowerCase() !== login.toLowerCase()
  );
}

const line = async (
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
) => (await execute(command, args, { ...options, timeout: 5000 }).catch(() => ({ stdout: '' }))).stdout;

/** The account's full name: `id -F` on macOS, elsewhere the first part of its entry's comment. */
async function accountName(uid: number): Promise<string> {
  if (process.platform === 'darwin') return line('/usr/bin/id', ['-F']);
  const entries =
    (await line('getent', ['passwd', String(uid)])) || (await fs.readFile('/etc/passwd', 'utf8').catch(() => ''));
  const entry = entries.split('\n').find((row) => row.split(':')[2] === String(uid));
  return entry?.split(':')[4]?.split(',')[0] ?? '';
}

/** The account this runs under. One with no entry on the system (a container's, say) has no name to read. */
function account(): { uid: number | null; username: string } {
  try {
    return userInfo();
  } catch {
    return { uid: null, username: '' };
  }
}

/** Every name found, or none: whatever fails here is only a name not known. */
export async function ownNames(env: NodeJS.ProcessEnv, cwd: string | null): Promise<string[]> {
  const { uid, username } = account();
  // Without Apple's developer tools, their `git` opens a window that offers to install them.
  const git = process.platform !== 'darwin' || !!(await line('/usr/bin/xcode-select', ['-p'])).trim();
  const [full, configured] = await Promise.all([
    uid === null ? '' : accountName(uid),
    git ? line('git', ['config', '--get-all', 'user.name'], { cwd: cwd ?? '/', env }) : '',
  ]);
  return fullNames([full, ...configured.split('\n')], username);
}
