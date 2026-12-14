import { spawnSync } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { release } from 'node:os';
import path from 'node:path';

export function windowsStartupMessage(systemRoot: string | undefined, release = false): string {
  let hasDistribution = false;
  if (systemRoot && /^[a-z]:[\\/]/i.test(systemRoot)) {
    // Use the inbox executable so a program in the current directory cannot
    // intercept the probe. Listing distributions does not start one.
    const probe = spawnSync(path.win32.join(systemRoot, 'System32', 'wsl.exe'), ['--list', '--quiet'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { SystemRoot: systemRoot },
      timeout: 3000,
      maxBuffer: 8192,
    });
    hasDistribution =
      probe.status === 0 &&
      (probe.stdout
        ?.toString('utf8')
        .replace(/\0/g, '')
        .split(/\r?\n/u)
        .some((name) => !!name.trim() && !/^docker-desktop(?:-data)?$/i.test(name.trim())) ??
        false);
  }
  return (
    'ColdHarvest runs inside WSL on Windows.\n' +
    (hasDistribution
      ? 'WSL is installed. Open your WSL terminal.\n'
      : 'Run wsl --install in an administrator PowerShell, restart Windows, and open Ubuntu.\n') +
    (release
      ? 'Install Node 24 there, then run npx coldharvest go (or npm install -g coldharvest).\n'
      : 'For the development build, follow the ColdHarvest README: install Node 24 and pnpm, run pnpm install --frozen-lockfile, then pnpm install:local.\n') +
    'Run the same command there with coldharvest, or ch if its shortcut is installed.\n'
  );
}

export const wslWindowsDriveMessage =
  'ColdHarvest results must live on the WSL Linux filesystem, for example ~/coldharvest-runs. ' +
  'Windows drive mounts under /mnt do not reliably enforce owner-only permissions.';

const driveMount = /^\/mnt\/[a-z](?:\/|$)/i;

export function isWsl(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return process.platform === 'linux' && !!(env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft/i.test(release()));
}

const mountPoint = (line: string) =>
  line
    .split(' - ', 2)[0]
    ?.split(' ')[4]
    ?.replace(/\\([0-7]{3})/gu, (_, code) => String.fromCharCode(parseInt(code, 8)));
const driveFilesystem = (line: string) => {
  const [type, , options] = line.split(' - ', 2)[1]?.split(' ') ?? [];
  return type === 'drvfs' || (type === '9p' && /(?:^|,)aname=drvfs(?:$|[;,])/u.test(options ?? ''));
};

/** Match the innermost visible mount, including configured automount roots and bind mounts. */
export function wslDriveMountAt(location: string, mountInfo: string): boolean | undefined {
  let windows: boolean | undefined;
  let best = -1;
  for (const line of mountInfo.split('\n')) {
    const point = mountPoint(line);
    if (!point || point.length < best || (point !== '/' && location !== point && !location.startsWith(point + '/')))
      continue;
    best = point.length;
    windows = driveFilesystem(line);
  }
  return windows;
}

/** #114: whether a Windows drive is mounted strictly below `location`, such as a separate `files/` or `lean/`. */
export function wslDriveMountWithin(location: string, mountInfo: string): boolean {
  const prefix = location === '/' ? '/' : location + '/';
  // A later mount at the same point stacks over an earlier one; only the visible one counts.
  const visible = new Map<string, boolean>();
  for (const line of mountInfo.split('\n')) {
    const point = mountPoint(line);
    if (point?.startsWith(prefix)) visible.set(point, driveFilesystem(line));
  }
  return [...visible.values()].some(Boolean);
}

export interface WslPathOptions {
  /** Also refuse a Windows drive mounted anywhere below an existing location. */
  within?: boolean;
  /** The mount table; tests supply a fixture instead of the host's. */
  mountInfo?: () => Promise<string>;
}

export async function isWslWindowsPath(
  location: string | null,
  env: Readonly<NodeJS.ProcessEnv>,
  options: WslPathOptions = {}
): Promise<boolean> {
  if (!location || !isWsl(env)) return false;
  const absolute = path.resolve(location);
  let candidate = absolute;
  while (true) {
    const physical = await realpath(candidate).catch(() => null);
    if (physical) {
      const mounts = await (options.mountInfo?.() ?? readFile('/proc/self/mountinfo', 'utf8')).catch(() => '');
      const mounted = wslDriveMountAt(physical, mounts);
      if (mounted === undefined)
        throw new Error(
          'ColdHarvest could not determine the WSL backing filesystem. Check that /proc/self/mountinfo is readable.'
        );
      // A missing default drive path may resolve only as far as /mnt. Keep the warning for
      // that spelling, while using the actual innermost mount for existing Linux folders.
      return (
        mounted ||
        (candidate !== absolute && driveMount.test(absolute) && !driveMount.test(candidate)) ||
        (!!options.within && candidate === absolute && wslDriveMountWithin(physical, mounts))
      );
    }
    const parent = path.dirname(candidate);
    if (candidate === parent) throw new Error('ColdHarvest could not determine the WSL backing filesystem.');
    candidate = parent;
  }
}
