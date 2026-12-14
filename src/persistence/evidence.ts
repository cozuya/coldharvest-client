import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import path from 'node:path';
import { transportBytesDigest, transportLimits, idSchema } from '@coldharvest/contracts/go-v1';
import { JournalError } from './journal.ts';
import {
  publishImmutable,
  settlePublishedFile,
  stagingPrefix,
  syncDirectory,
  ImmutableFileError,
} from './atomic-file.ts';
export { syncDirectory } from './atomic-file.ts';

/** The largest piece read into memory by the streaming paths: one transfer chunk. */
const pieceBytes = 4 * 1024 * 1024;
async function digestOf(handle: fs.FileHandle, byteLength: number): Promise<string> {
  const hash = createHash('sha256'),
    buffer = Buffer.alloc(pieceBytes);
  for (let offset = 0; offset < byteLength; ) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, byteLength - offset), offset);
    if (!bytesRead) throw new JournalError('corrupt');
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest('hex');
}
export interface RetainedFile {
  file: string;
  sha256: string;
  byteLength: number;
}
export async function privateFolder(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.()))
  )
    throw new JournalError('unsafe');
}
export class EvidenceStore {
  readonly root: string;
  private readonly base: string;
  readonly accountId: string;
  readonly invocationId: string;
  /** The largest artifact retained. go-v1 callers keep its limit; go-v2 passes its own (2 GiB). */
  private readonly maxBytes: number;
  constructor(base: string, accountId: string, invocationId: string, maxBytes: number = transportLimits.artifactBytes) {
    this.base = base;
    this.maxBytes = maxBytes;
    this.accountId = accountId;
    this.invocationId = invocationId;
    idSchema.parse(accountId);
    idSchema.parse(invocationId);
    this.root = path.join(path.resolve(base), accountId, invocationId);
  }
  get blobRoot(): string {
    return path.join(this.root, 'blobs');
  }
  async initialize(): Promise<void> {
    for (const directory of [
      path.resolve(this.base),
      path.join(path.resolve(this.base), this.accountId),
      this.root,
      this.blobRoot,
    ])
      await privateFolder(directory);
  }
  async blobDirectory(): Promise<string> {
    await this.initialize();
    return this.blobRoot;
  }
  async put(bytes: Uint8Array): Promise<RetainedFile> {
    if (bytes.byteLength > this.maxBytes) throw new JournalError('storage');
    await this.initialize();
    const sha256 = await transportBytesDigest(bytes),
      file = `blobs/${sha256}`;
    try {
      await publishImmutable(this.blobRoot, sha256, Buffer.from(bytes));
      await this.read({ file, sha256, byteLength: bytes.byteLength });
    } catch (error) {
      if (error instanceof JournalError) throw error;
      throw new JournalError(
        error instanceof ImmutableFileError ? (error.reason === 'unsafe' ? 'unsafe' : 'corrupt') : 'storage'
      );
    }
    return { file, sha256, byteLength: bytes.byteLength };
  }
  async read(retained: RetainedFile): Promise<Buffer> {
    if (
      retained.file !== `blobs/${retained.sha256}` ||
      !/^[a-f0-9]{64}$/.test(retained.sha256) ||
      !Number.isSafeInteger(retained.byteLength) ||
      retained.byteLength < 0 ||
      retained.byteLength > this.maxBytes
    )
      throw new JournalError('unsafe');
    await this.initialize();
    try {
      await settlePublishedFile(this.blobRoot, retained.sha256);
    } catch (error) {
      if (error instanceof ImmutableFileError) throw new JournalError('unsafe');
      throw error;
    }
    const handle = await fs.open(
      path.join(this.root, retained.file),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size !== retained.byteLength ||
        (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.()))
      )
        throw new JournalError('unsafe');
      const buffer = Buffer.alloc(retained.byteLength + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const bytes = buffer.subarray(0, offset);
      if (bytes.length !== retained.byteLength || (await transportBytesDigest(bytes)) !== retained.sha256)
        throw new JournalError('corrupt');
      return bytes;
    } finally {
      await handle.close();
    }
  }
  /**
   * Retains a file without holding it in memory: it is copied and hashed in bounded pieces, then published
   * under its digest. An existing blob with that digest is kept, after its bytes are checked the same way.
   */
  async putFile(source: string): Promise<RetainedFile> {
    await this.initialize();
    const blobs = this.blobRoot,
      staged = path.join(blobs, `.incoming-${randomUUID()}.tmp`);
    try {
      const input = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let byteLength = 0;
      const hash = createHash('sha256');
      try {
        const info = await input.stat();
        if (!info.isFile() || info.size > this.maxBytes) throw new JournalError('storage');
        const output = await fs.open(staged, 'wx', 0o600);
        try {
          const buffer = Buffer.alloc(pieceBytes);
          for (;;) {
            const { bytesRead } = await input.read(buffer, 0, buffer.length, byteLength);
            if (!bytesRead) break;
            byteLength += bytesRead;
            if (byteLength > this.maxBytes) throw new JournalError('storage');
            hash.update(buffer.subarray(0, bytesRead));
            await output.writeFile(buffer.subarray(0, bytesRead));
          }
          await output.sync();
        } finally {
          await output.close();
        }
      } finally {
        await input.close();
      }
      const sha256 = hash.digest('hex'),
        retained = { file: `blobs/${sha256}`, sha256, byteLength };
      // Under the publisher's own staging name, an interruption between the link and the unlink is settled
      // by the next reader, exactly as for `put`.
      const named = path.join(blobs, `${stagingPrefix(sha256)}${randomUUID()}.tmp`);
      await fs.rename(staged, named);
      try {
        await fs.link(named, path.join(blobs, sha256));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      // Another reader of this digest may already have settled the staging link.
      await fs.unlink(named).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
      // Also when another writer published it: that writer may not have synced yet, and the caller is
      // about to journal a reference to this blob.
      await syncDirectory(blobs);
      // Either way the published bytes are the retained ones: same length, same digest.
      const handle = await this.open(retained);
      try {
        if ((await digestOf(handle, byteLength)) !== sha256) throw new JournalError('corrupt');
      } finally {
        await handle.close();
      }
      return retained;
    } catch (error) {
      await fs.unlink(staged).catch(() => {});
      if (error instanceof JournalError) throw error;
      throw new JournalError('storage');
    }
  }
  /** A private, single-link blob of exactly the recorded length, opened for reading. */
  private async open(retained: RetainedFile): Promise<fs.FileHandle> {
    if (
      retained.file !== `blobs/${retained.sha256}` ||
      !/^[a-f0-9]{64}$/.test(retained.sha256) ||
      !Number.isSafeInteger(retained.byteLength) ||
      retained.byteLength < 0 ||
      retained.byteLength > this.maxBytes
    )
      throw new JournalError('unsafe');
    await this.initialize();
    try {
      await settlePublishedFile(this.blobRoot, retained.sha256);
    } catch (error) {
      if (error instanceof ImmutableFileError) throw new JournalError('unsafe');
      throw error;
    }
    const handle = await fs.open(
      path.join(this.root, retained.file),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size !== retained.byteLength ||
      (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.()))
    ) {
      await handle.close();
      throw new JournalError('unsafe');
    }
    return handle;
  }
  /**
   * One bounded piece of a retained blob, for chunked transfer. The piece is not checked against the blob's
   * digest here: the receiver checks each chunk's own digest and the whole artifact's at finalization.
   */
  async readRange(retained: RetainedFile, offset: number, length: number): Promise<Buffer> {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      length > pieceBytes ||
      offset + length > retained.byteLength
    )
      throw new JournalError('unsafe');
    const handle = await this.open(retained);
    try {
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
        if (!bytesRead) throw new JournalError('corrupt');
        read += bytesRead;
      }
      return buffer;
    } finally {
      await handle.close();
    }
  }
  async find(sha256: string, byteLength: number): Promise<RetainedFile | null> {
    const retained = { file: `blobs/${sha256}`, sha256, byteLength };
    try {
      await this.read(retained);
      return retained;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  async findDigest(sha256: string, maxBytes: number): Promise<RetainedFile | null> {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new JournalError('unsafe');
    await this.initialize();
    try {
      const info = await fs.lstat(path.join(this.root, 'blobs', sha256));
      if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) throw new JournalError('unsafe');
      return await this.find(sha256, info.size);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
}
