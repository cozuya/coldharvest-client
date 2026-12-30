import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

export class PathLockBusy extends Error {
  /** #164: the live process that holds the lock, when it is known. */
  readonly pid: number | null;
  constructor(pid: number | null = null) {
    super();
    this.pid = pid;
  }
}

// Resolve aliases of the parent without following the leaf. The destination itself may be missing.
export async function physicalDestination(destination: string): Promise<string> {
  return path.join(await fs.realpath(path.dirname(path.resolve(destination))), path.basename(destination));
}

/**
 * Publish a populated directory atomically. Rename can replace an empty directory,
 * but it cannot replace one with another writer's marker.
 */
export async function acquirePathLock(lockRoot: string, destination: string): Promise<() => Promise<void>> {
  await fs.mkdir(lockRoot, { recursive: true, mode: 0o700 });
  // Resolve parent aliases, and share locks across case and normalization variants
  // even before the folder exists. Distinct case-sensitive paths may contend.
  const physical = await physicalDestination(destination);
  const key = createHash('sha256').update(physical.normalize('NFC').toLowerCase().normalize('NFC')).digest('hex');
  const directory = path.join(lockRoot, `${key}.lock.d`);
  const marker = `${process.pid}-${randomUUID()}`;
  const staged = await fs.mkdtemp(path.join(lockRoot, `${key}.tmp-`));
  try {
    await fs.writeFile(path.join(staged, marker), (await processIdentity(process.pid)) ?? '', {
      flag: 'wx',
      mode: 0o600,
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.rename(staged, directory);
        return async () => {
          await fs.unlink(path.join(directory, marker)).catch(() => {});
          await fs.rmdir(directory).catch(() => {});
        };
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      const entries = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      if (entries.length) {
        const owner = entries.length === 1 && /^([1-9]\d*)-[0-9a-f-]{36}$/.exec(entries[0]!);
        if (!owner) throw new PathLockBusy();
        const pid = Number(owner[1]);
        const ownerMarker = path.join(directory, owner[0]);
        if (alive(pid)) {
          const recorded = await fs.readFile(ownerMarker, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (recorded === null) continue;
          const current = await processIdentity(pid);
          if (!recorded || !current || recorded === current) throw new PathLockBusy(pid);
        }
        // A competing reclaimer may already have acquired the lock. Only this
        // dead owner's unique marker can be removed by either reclaimer.
        await fs.unlink(ownerMarker).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code ?? '')) throw error;
      });
    }
    throw new PathLockBusy();
  } finally {
    await fs.rm(staged, { recursive: true, force: true });
  }
}
/** 0.1.34: the other live processes that hold a lock directly in `lockRoot`. Reads only: a dead owner's lock stays. */
export async function livePathLocks(lockRoot: string): Promise<number[]> {
  const held: number[] = [];
  for (const name of await fs.readdir(lockRoot).catch(() => [] as string[])) {
    if (!name.endsWith('.lock.d')) continue;
    for (const marker of await fs.readdir(path.join(lockRoot, name)).catch(() => [] as string[])) {
      const pid = Number(/^([1-9]\d*)-[0-9a-f-]{36}$/.exec(marker)?.[1] ?? 0);
      if (!pid || pid === process.pid || !alive(pid)) continue;
      const recorded = await fs.readFile(path.join(lockRoot, name, marker), 'utf8').catch(() => null);
      if (recorded === null) continue;
      const current = await processIdentity(pid);
      if (!recorded || !current || recorded === current) held.push(pid);
    }
  }
  return held;
}
/** Distinguish a recycled PID from the process that wrote the marker. A live process never expires by age. */
export async function processIdentity(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') {
      const [boot, stat] = await Promise.all([
        fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
        fs.readFile(`/proc/${pid}/stat`, 'utf8'),
      ]);
      // The process name is parenthesized and can contain spaces or closing parentheses.
      // Start time is field 22, in ticks since boot.
      const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      return started && /^\d+$/.test(started) ? `${boot.trim()}:${started}` : null;
    }
    const { stdout } = await promisify(execFile)('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      timeout: 1000,
    });
    return stdout.trim() || null;
  } catch {
    // Conservatively keep a live PID's lock on hosts where its start identity cannot be read.
    return null;
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
