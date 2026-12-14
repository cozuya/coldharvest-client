// C6: a refused sign-in budget, remembered across commands. When the service asks this client to wait longer than a
// command waits by itself, the next command inside that window is answered here, without sending the request again.

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readPrivateBytes } from '../providers/storage.ts';

export interface ServiceHold {
  /** Epoch milliseconds until which the service refuses the request. */
  readonly until: number;
  /** The service's own words for the refusal, as it sent them (untrusted: sanitized where shown). */
  readonly message: string | null;
}

export interface ServiceHolds {
  read(key: string, now: number): Promise<ServiceHold | null>;
  write(key: string, hold: ServiceHold): Promise<void>;
}

/** The longest hold kept: a budget window the service names past this is not trusted to the local clock. */
export const MAX_HOLD_MS = 24 * 60 * 60 * 1000;
const MAX_HOLD_BYTES = 4096;

const live = (value: unknown, now: number): value is ServiceHold =>
  typeof value === 'object' &&
  value !== null &&
  Number.isFinite((value as ServiceHold).until) &&
  (value as ServiceHold).until > now &&
  (value as ServiceHold).until <= now + MAX_HOLD_MS &&
  ((value as ServiceHold).message === null || typeof (value as ServiceHold).message === 'string');

/**
 * Holds in a private folder of the build profile's state, one small file per budget, so two commands never overwrite
 * each other's hold. A missing, damaged, oversized, linked or non-private file holds nothing: the service still
 * enforces its own budget, so losing a hold only costs one refused request.
 */
export class FileServiceHolds implements ServiceHolds {
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = directory;
  }
  private name(key: string) {
    return createHash('sha256').update(key).digest('hex').slice(0, 32) + '.json';
  }
  async read(key: string, now: number): Promise<ServiceHold | null> {
    try {
      const parsed = JSON.parse((await readPrivateBytes(this.directory, this.name(key), MAX_HOLD_BYTES)).toString());
      return live(parsed, now) ? { until: parsed.until, message: parsed.message } : null;
    } catch {
      return null;
    }
  }
  async write(key: string, hold: ServiceHold): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = path.join(this.directory, this.name(key));
    const staged = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(staged, JSON.stringify(hold) + '\n', { mode: 0o600, flag: 'wx' });
      await fs.rename(staged, target);
    } finally {
      await fs.rm(staged, { force: true });
    }
  }
}
