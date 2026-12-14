// A synthetic solve capture on disk, and a transfer that takes what is delivered and keeps none of it.
// Run as a script it writes a capture, or delivers one and prints the peak resident memory of that process
// (see test/launch-capture.test.mts):
//   node test/helpers/capture-fixture.mts write <directory> <files> <bytesPerFile>
//   node test/helpers/capture-fixture.mts deliver <directory> <recordSha256> Nothing here calls a service or a provider.
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalTransportJson } from '@coldharvest/contracts/go-v2';
import { captureSolve } from '../../src/launch/solve.ts';
import type { ContentRef, DispatchProof, LaunchTransfer, UploadRequest } from '../../src/launch/transfer.ts';
import type { LaunchPrepared } from '../../src/providers/types.ts';

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const hostPath = '/synthetic/host/scratch';
export interface CaptureFile {
  path: string;
  bytes: Buffer;
  root?: 'research' | 'runtime';
}
/** Writes the private record and its files as an executor leaves them, and returns the receipt's binding. */
export async function writeCapture(
  directory: string,
  files: AsyncIterable<CaptureFile> | Iterable<CaptureFile>,
  change: (record: Record<string, any>) => void = () => {}
) {
  const recorded = [];
  for await (const file of files) {
    const location = path.join(directory, 'computation', 'files', ...file.path.split('/'));
    await fs.mkdir(path.dirname(location), { recursive: true, mode: 0o700 });
    await fs.writeFile(location, file.bytes, { mode: 0o600 });
    recorded.push({
      path: file.path,
      sha256: sha256(file.bytes),
      byteLength: file.bytes.byteLength,
      root: file.root ?? 'research',
    });
  }
  const command = 'python3 run.py';
  const at = '2026-11-12T00:00:00.000Z';
  const record: Record<string, any> = {
    format: 'coldharvest-computation-record-v4',
    fileAccounting: {
      format: 'file-accounting-v1',
      livePeak: null,
      capture: {
        source: 'client_capture',
        capturedAt: at,
        complete: true,
        gaps: 0,
        totalFiles: recorded.length,
        enumeratedFiles: recorded.length,
      },
    },
    commands: [
      {
        sequence: 1,
        command,
        commandTruncated: false,
        commandBytes: Buffer.byteLength(command),
        commandSha256: sha256(command),
        cwd: null,
        exitCode: 0,
        durationMs: 5,
        output: `done in ${hostPath}/work\n`,
        truncated: false,
      },
    ],
    omittedCommands: 0,
    files: recorded,
    omittedFiles: { unsafePath: 0, fileLimit: 0, sizeLimit: 0 },
    hostPaths: [{ value: hostPath, token: '<scratch>' }],
  };
  change(record);
  const text = canonicalTransportJson(record);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(directory, 'computation.json'), text, { mode: 0o600 });
  return { recordSha256: sha256(text) };
}
/** A transfer that answers like the real one and holds nothing: what it was given is counted and dropped. */
export function discardingTransfer() {
  const seen = {
    uploads: 0,
    bytes: 0,
    largestBatchBytes: 0,
    /** How many requests each batch held, in order. */
    batches: [] as number[],
    labels: [] as string[],
    kept: new Map<string, Buffer>(),
  };
  let keep = false;
  let before: ((batch: number) => Promise<void>) | null = null;
  const take = (request: UploadRequest): ContentRef => {
    const bytes = 'bytes' in request.source ? request.source.bytes : null;
    if (!bytes) throw new Error('the fixture takes in-memory sources only');
    seen.uploads++;
    seen.bytes += bytes.byteLength;
    seen.labels.push(request.label);
    if (keep) seen.kept.set(request.label, Buffer.from(bytes));
    return { id: randomUUID(), sha256: sha256(bytes), byteLength: bytes.byteLength };
  };
  // Uploads an earlier delivery journaled: a label and its retained bytes.
  const journaled: { label: string; bytes: Buffer }[] = [];
  const transfer = {
    session: { entry: async () => ({ uploads: journaled.map(({ label }) => ({ label, file: label })) }) },
    store: {
      find: async () => null,
      read: async ({ file }: { file: string }) => journaled.find(({ label }) => label === file)!.bytes,
    },
    upload: async (request: UploadRequest) => take(request),
    uploadMany: async (requests: readonly UploadRequest[]) => {
      await before?.(seen.batches.length);
      seen.batches.push(requests.length);
      seen.largestBatchBytes = Math.max(
        seen.largestBatchBytes,
        requests.reduce(
          (total, request) => total + ('bytes' in request.source ? request.source.bytes.byteLength : 0),
          0
        )
      );
      return requests.map(take);
    },
    uploadJson: async (request: Omit<UploadRequest, 'source' | 'mediaType'> & { value: unknown }) =>
      take({
        ...request,
        mediaType: 'application/json',
        source: { bytes: Buffer.from(canonicalTransportJson(request.value)) },
      }),
    snapshot: async () => ({ snapshotId: randomUUID() }),
  } as unknown as LaunchTransfer;
  return {
    transfer,
    seen,
    /** Keeps what is delivered from now on (small fixtures only). */
    keep() {
      keep = true;
    },
    /** Records an upload as an earlier delivery journaled it. */
    journal(label: string, bytes: Buffer) {
      journaled.push({ label, bytes });
    },
    /** Runs before each batch is taken, with the number of batches taken so far. */
    beforeBatch(hook: (batch: number) => Promise<void>) {
      before = hook;
    },
  };
}
export async function deliver(
  directory: string,
  binding: { recordSha256: string } | null,
  transfer: LaunchTransfer,
  provider = 'openai',
  reserveUpload?: Parameters<typeof captureSolve>[6],
  { clientExecutionId = randomUUID(), cited }: { clientExecutionId?: string; cited?: ReadonlySet<string> } = {}
) {
  const prepared = {
    directory,
    request: { task: { id: randomUUID(), model: { provider } } },
  } as unknown as LaunchPrepared;
  const proof: DispatchProof = {
    kind: 'dispatch',
    executionId: randomUUID(),
    dispatchId: randomUUID(),
    clientExecutionId,
  };
  return captureSolve(
    transfer,
    prepared,
    { computation: binding } as never,
    proof,
    randomUUID(),
    new AbortController().signal,
    reserveUpload,
    cited
  );
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [mode, directory] = [process.argv[2]!, process.argv[3]!];
  if (mode === 'write') {
    // Writing the fixture is not part of what is measured: it has a process of its own.
    const [count, size] = [Number(process.argv[4]), Number(process.argv[5])];
    const files = (async function* () {
      for (let index = 0; index < count; index++) {
        // Distinct and cheap to make: a counter in front of a filled block.
        const bytes = Buffer.alloc(size, 65 + (index % 26));
        bytes.write(`synthetic ${index}\n`);
        yield { path: `out/part-${index}.bin`, bytes };
      }
    })();
    process.stdout.write(JSON.stringify(await writeCapture(directory, files)));
  } else {
    const { transfer, seen } = discardingTransfer();
    const capture = await deliver(directory, { recordSha256: process.argv[4]! }, transfer);
    process.stdout.write(
      JSON.stringify({
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
        files: capture.producedPaths.length,
        deliveredBytes: seen.bytes,
        largestBatchBytes: seen.largestBatchBytes,
      })
    );
  }
}
