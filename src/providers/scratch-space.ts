// Participating solves share a volume budget across CLI processes on this host.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { acquirePathLock, PathLockBusy, processIdentity } from '../persistence/path-lock.ts';
import { allocatedScratchBytes, type ScratchObservation } from './computation.ts';
import type { CapacityStop } from './types.ts';

export const hostReserveBytes = 1024 ** 3;
type Root = 'research' | 'runtime';
type Volume = { device: string; pool?: string; available: number; exclusiveBlocks?: boolean };
type Roots = { research?: string; runtime?: string };
type Evidence = {
  directory: string;
  capture: number;
  runtimeCopy: number;
  staging?: { directory: string; bytes: number };
};
const bytesSchema = z.number().int().nonnegative();
const accountSchema = z.strictObject({
  grants: z.array(
    z.strictObject({
      name: z.string().regex(/^[1-9]\d*-[0-9a-f-]{36}\.grant$/),
      owner: z.string().min(1),
      volumes: z.array(
        z.strictObject({
          device: z.string(),
          bytes: bytesSchema,
          scratch: bytesSchema,
          directories: z.array(z.string()).max(2),
        })
      ),
    })
  ),
  remaining: z.array(z.strictObject({ device: z.string(), bytes: bytesSchema })),
});

export class ScratchAdmissionError extends Error {
  readonly stop: CapacityStop;
  constructor(stop: CapacityStop) {
    super('Insufficient free space for solve scratch.');
    this.stop = stop;
  }
}
const mountRole = (roles: Set<Root>): CapacityStop['root'] =>
  roles.size > 1 ? 'combined' : (roles.values().next().value ?? 'evidence');

async function inspectVolume(directory: string): Promise<Volume> {
  const [mount, space] = await Promise.all([
    fs.stat(directory, { bigint: true }),
    fs.statfs(directory, { bigint: true }),
  ]);
  const available = space.bavail * space.bsize;
  return {
    device: mount.dev.toString(),
    // Sibling APFS volumes may draw from one container. A common pool across
    // Mac mounts is conservative even when a participant uses separate drives.
    ...(process.platform === 'darwin' ? { pool: 'macos-shared-capacity' } : {}),
    // ext2/3/4 do not reflink file data. On other filesystems stat.blocks may count the same extents twice.
    exclusiveBlocks: process.platform === 'linux' && space.type === 0xef53n,
    available: Number(available > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : available),
  };
}

// A dead CLI may still own a launchd coalition. Revoke its permission to start
// before examining the binding published by the controller. Only a positive kernel
// observation, a reboot, or the controller's confirmed cleanup can retire the charge.
export async function macGrantSettled(marker: string): Promise<boolean> {
  const owner = marker + '.owner';
  try {
    await fs.lstat(owner);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  try {
    const execute = promisify(execFile);
    await execute('/usr/bin/xcode-select', ['-p'], { timeout: 2000, env: { PATH: '/usr/bin:/bin' } });
    await execute(
      '/usr/bin/python3',
      ['-I', fileURLToPath(new URL('./macos-job.py', import.meta.url)), '--settled', owner],
      { timeout: 4000, env: { PATH: '/usr/bin:/bin' } }
    );
  } catch {
    // The controller may have confirmed cleanup and removed the owner during the query.
    try {
      await fs.lstat(owner);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    return false;
  }
  await fs.rm(owner, { force: true });
  return true;
}

async function admissionLock(directory: string) {
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      return await acquirePathLock(directory, path.join(directory, 'admission'));
    } catch (error) {
      if (!(error instanceof PathLockBusy) || performance.now() >= deadline) throw error;
      await delay(25);
    }
  }
}

export async function reserveScratchSpace(
  registry: string,
  roots: Roots,
  pinned: number,
  evidence: Evidence,
  inspect = inspectVolume,
  reserve = hostReserveBytes,
  occupied = allocatedScratchBytes
) {
  await fs.mkdir(registry, { recursive: true, mode: 0o700 });
  const unlock = await admissionLock(registry);
  const name = `${process.pid}-${randomUUID()}.grant`;
  const claim = path.join(registry, name);
  const volumes = new Map<
    string,
    {
      directories: Map<string, string>;
      roots: Root[];
      mounts: Map<string, Set<Root>>;
      leastMount: string;
      available: number;
      evidence: number;
      allowance: number;
      exclusiveBlocks: boolean;
    }
  >();
  const ledgerPath = path.join(registry, 'account.json');
  try {
    const saved = await fs.readFile(ledgerPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const ledger = saved === null ? { grants: [], remaining: [] } : accountSchema.parse(JSON.parse(saved));
    const remaining = new Map(ledger.remaining.map(({ device, bytes }) => [device, bytes]));
    const active: typeof ledger.grants = [];
    for (const grant of ledger.grants) {
      const marker = path.join(registry, grant.name);
      const pid = Number(grant.name.split('-')[0]);
      let present = true;
      try {
        await fs.access(marker);
        process.kill(pid, 0);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ESRCH') present = false;
        else if (code !== 'EPERM') throw error;
      }
      const owner = present ? await processIdentity(pid) : null;
      if (present && (!owner || owner === grant.owner)) active.push(grant);
      else {
        await fs.rm(marker, { force: true });
        if (process.platform === 'darwin' && !(await macGrantSettled(marker))) {
          active.push(grant);
          continue;
        }
        // This is a ceiling, not a refund of free space. The next admission also reads the
        // device and can credit only exclusive blocks held by peers that are still active.
        for (const { device, bytes } of grant.volumes) {
          const previous = remaining.get(device);
          if (previous !== undefined) remaining.set(device, previous + bytes);
        }
      }
    }
    const activeDevices = new Set(active.flatMap((grant) => grant.volumes.map((volume) => volume.device)));
    for (const device of remaining.keys()) if (!activeDevices.has(device)) remaining.delete(device);

    const directories = {
      ...roots,
      evidence: evidence.directory,
      ...(evidence.staging ? { staging: evidence.staging.directory } : {}),
    };
    for (const [key, directory] of Object.entries(directories)) {
      const { device, pool = device, available, exclusiveBlocks } = await inspect(directory);
      const volume = volumes.get(pool) ?? {
        directories: new Map<string, string>(),
        available,
        roots: [],
        mounts: new Map<string, Set<Root>>(),
        leastMount: device,
        evidence: 0,
        allowance: 0,
        exclusiveBlocks: exclusiveBlocks === true,
      };
      if (available < volume.available) volume.leastMount = device;
      volume.available = Math.min(volume.available, available);
      const roles = volume.mounts.get(device) ?? new Set<Root>();
      if (key === 'research' || key === 'runtime') roles.add(key);
      volume.mounts.set(device, roles);
      if (key === 'evidence') volume.evidence += evidence.capture + evidence.runtimeCopy;
      else if (key === 'staging') volume.evidence += evidence.staging!.bytes;
      else volume.roots.push(key as Root);
      volume.directories.set(directory, device);
      volumes.set(pool, volume);
    }
    const charges = [];
    for (const [device, volume] of volumes) {
      const peers = active.flatMap((grant) => grant.volumes).filter((item) => item.device === device);
      const other = peers.reduce((sum, item) => sum + item.bytes, 0);
      let headroom = volume.available - reserve;
      const epoch = remaining.get(device);
      let spendable = headroom - other;
      const wanted = volume.evidence + (volume.roots.length ? Math.min(pinned, Math.floor(headroom / 2)) : 0);
      if (volume.exclusiveBlocks && epoch !== undefined && spendable < Math.min(wanted, epoch)) {
        // Free space may have fallen because of an unrelated writer. Credit only blocks
        // seen in a participating workspace, never the bytes set aside for evidence.
        let used = 0;
        for (const peer of peers) {
          if (peer.scratch) used += Math.min(peer.scratch, await occupied(peer.directories, device));
        }
        for (const [directory, mount] of volume.directories) {
          const after = await inspect(directory);
          if (after.device !== mount || (after.pool ?? mount) !== device) throw new Error('Scratch volume changed.');
          volume.available = Math.min(volume.available, after.available);
        }
        headroom = volume.available - reserve;
        spendable = headroom - other + used;
      }
      // Across all admissions in this membership epoch, total grants cannot exceed the
      // original free budget. Deleting files between readings cannot mint more capacity.
      const pool = Math.min(spendable, epoch ?? spendable);
      const free = pool - volume.evidence;
      const hasScratch = volume.roots.length > 0;
      volume.allowance = hasScratch ? Math.min(pinned, Math.floor(headroom / 2), free) : 0;
      if (free < 0 || (hasScratch && volume.allowance <= 0)) {
        const root =
          headroom < volume.evidence + Number(hasScratch)
            ? mountRole(volume.mounts.get(volume.leastMount)!)
            : (volume.roots[0] ?? 'evidence');
        const bound = headroom <= 0 ? reserve : reserve + volume.evidence;
        throw new ScratchAdmissionError({
          reason:
            headroom <= 0
              ? 'host_reserve'
              : headroom < volume.evidence + Number(hasScratch)
                ? 'evidence_reserve'
                : 'already_reserved',
          root,
          observed: volume.available,
          bound,
        });
      }
      const bytes = volume.evidence + volume.allowance;
      remaining.set(device, pool - bytes);
      charges.push({ device, bytes, scratch: volume.allowance, directories: volume.roots.map((root) => roots[root]!) });
    }
    const owner = await processIdentity(process.pid);
    if (!owner) throw new Error('Cannot identify scratch reservation owner.');
    const next = {
      grants: [...active, { name, owner, volumes: charges }],
      remaining: [...remaining].map(([device, bytes]) => ({ device, bytes })),
    };
    const temp = claim + '.tmp';
    try {
      await fs.writeFile(claim, '', { flag: 'wx', mode: 0o600 });
      await fs.writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, ledgerPath);
    } catch (error) {
      await fs.rm(claim, { force: true });
      throw error;
    } finally {
      await fs.rm(temp, { force: true });
    }
  } finally {
    await unlock();
  }
  const workspace = [...volumes.values()].find((volume) => volume.roots.includes('research'));
  return {
    ...(process.platform === 'darwin' && roots.research ? { scratchGrant: claim } : {}),
    workspaceAllowance: workspace?.allowance ?? 0,
    sharedRuntime: workspace?.roots.includes('runtime') ?? false,
    runtimeAllowance: [...volumes.values()].find((volume) => volume.roots.includes('runtime'))?.allowance,
    async check(observation: ScratchObservation, finalCapture = false): Promise<CapacityStop | undefined> {
      for (const [device, volume] of volumes) {
        const root = volume.roots.length > 1 ? 'combined' : (volume.roots[0] ?? 'evidence');
        if (!finalCapture) {
          for (const [directory, mount] of volume.directories) {
            const space = await inspect(directory);
            if (space.device !== mount || (space.pool ?? mount) !== device) throw new Error('Scratch volume changed.');
            if (space.available <= reserve)
              return {
                reason: 'host_reserve',
                root: mountRole(volume.mounts.get(mount)!),
                observed: space.available,
                bound: reserve,
              };
            if (space.available < reserve + volume.evidence)
              return {
                reason: 'evidence_reserve',
                root: mountRole(volume.mounts.get(mount)!),
                observed: space.available,
                bound: reserve + volume.evidence,
              };
          }
        }
        if (!volume.roots.length) continue;
        const bytes =
          volume.roots.length === Object.keys(roots).length
            ? observation.bytes
            : (observation.diagnostics?.roots ?? [])
                .filter((entry) => volume.roots.includes(entry.root))
                .reduce((sum, entry) => sum + entry.bytes, 0);
        if (volume.allowance < pinned && bytes > volume.allowance)
          return { reason: 'volume_allowance', root, observed: bytes, bound: volume.allowance };
      }
      return undefined;
    },
    async release() {
      await fs.rm(claim, { force: true });
    },
  };
}
