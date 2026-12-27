// Restrictive local-file fallback. A failed commit preserves staged bytes and stops future writes.
// No storage errors include a path, file contents, receipt or provider key.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

export class PrivateStoreError extends Error {
  readonly reason: 'unsafe' | 'corrupt' | 'busy' | 'storage' | 'conflict';
  constructor(reason: PrivateStoreError['reason']) {
    super(`Local credentials/settings ${reason}. Existing data was preserved; repair local setup before research.`);
    this.reason = reason;
  }
}
export class PrivateStore<T> {
  readonly file: string;
  private readonly schema: z.ZodType<T>;
  private readonly empty: () => T;
  private pending = Promise.resolve();
  constructor(file: string, schema: z.ZodType<T>, empty: () => T) {
    this.file = file;
    this.schema = schema;
    this.empty = empty;
  }
  private async directory(): Promise<void> {
    // POSIX modes cannot establish a private Windows ACL. Do not pretend the fallback protects keys.
    if (process.platform === 'win32') throw new PrivateStoreError('unsafe');
    const directory = path.dirname(this.file);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
      throw new PrivateStoreError('unsafe');
  }
  async read(): Promise<T> {
    return this.readState(false);
  }
  private async checkBusy(): Promise<void> {
    try {
      await fs.lstat(`${this.file}.lock`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    throw new PrivateStoreError('busy');
  }
  private async readState(underOwnLock: boolean): Promise<T> {
    try {
      await this.directory();
      if (!underOwnLock) await this.checkBusy();
      const names = await fs.readdir(path.dirname(this.file));
      if (names.some((name) => name.startsWith(`${path.basename(this.file)}.`) && name.endsWith('.tmp'))) {
        // A writer may have acquired the lock after our first check. Live staging is busy, not damaged.
        if (!underOwnLock) await this.checkBusy();
        for (const name of names.filter(
          (name) => name.startsWith(`${path.basename(this.file)}.`) && name.endsWith('.tmp')
        )) {
          const remaining = await fs.lstat(path.join(path.dirname(this.file), name)).catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (remaining) throw new PrivateStoreError('storage');
        }
      }
      const handle = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink > 1 || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
          throw new PrivateStoreError('unsafe');
        if (info.size > 1024 * 1024) throw new PrivateStoreError('corrupt');
        const bytes = await handle.readFile();
        if (bytes.length > 1024 * 1024) throw new PrivateStoreError('corrupt');
        const value = this.schema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        if (!value.success) throw new PrivateStoreError('corrupt');
        return value.data;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.empty();
      if (error instanceof PrivateStoreError) throw error;
      throw new PrivateStoreError(error instanceof SyntaxError || error instanceof TypeError ? 'corrupt' : 'storage');
    }
  }
  async update(change: (value: T) => void, options?: { setAsideUnreadable: boolean }): Promise<void> {
    const work = this.pending.then(async () => {
      await this.directory();
      const lock = `${this.file}.lock`;
      let handle: fs.FileHandle;
      try {
        handle = await fs.open(lock, 'wx', 0o600);
      } catch (error) {
        throw new PrivateStoreError((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'busy' : 'storage');
      }
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid }));
        await handle.sync();
        const names = await fs.readdir(path.dirname(this.file));
        if (names.some((name) => name.startsWith(`${path.basename(this.file)}.`) && name.endsWith('.tmp')))
          throw new PrivateStoreError('storage');
        const value = await this.readState(true).catch(async (error) => {
          if (!options?.setAsideUnreadable) throw error;
          // Only replace a private settings file under its writer lock, never a link or a directory.
          const info = await fs.lstat(this.file);
          if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()) throw error;
          await fs.rename(this.file, this.file + '.invalid-' + randomUUID());
          return this.empty();
        });
        change(value);
        const parsed = this.schema.safeParse(value);
        if (!parsed.success) throw new PrivateStoreError('corrupt');
        const bytes = Buffer.from(JSON.stringify(parsed.data));
        if (bytes.length > 1024 * 1024) throw new PrivateStoreError('storage');
        const temporary = `${this.file}.${randomUUID()}.tmp`;
        const output = await fs.open(temporary, 'wx', 0o600);
        try {
          await output.writeFile(bytes);
          await output.sync();
        } finally {
          await output.close();
        }
        await fs.rename(temporary, this.file);
        const directory = await fs.open(path.dirname(this.file), constants.O_RDONLY);
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      } finally {
        await handle.close();
        await fs.unlink(lock);
      }
    });
    this.pending = work.catch(() => {});
    try {
      await work;
    } catch (error) {
      if (error instanceof PrivateStoreError) throw error;
      throw new PrivateStoreError('storage');
    }
  }
}
