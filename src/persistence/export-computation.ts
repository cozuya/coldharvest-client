import {
  canonicalTransportJson,
  computationLogBytes,
  computationLogV3Bytes,
  computationLogV4Bytes,
  computationLogSchema,
  transportBytesDigest,
  transportPathKey,
  type ComputationLog,
} from '@coldharvest/contracts/go-v1';
import type { EvidenceTransfer } from '../workflow/transfer.ts';

export class ExportInventoryError extends Error {}
type Inventory = Awaited<ReturnType<EvidenceTransfer['recover']>>;
export type ExportCapture = {
  taskId: string;
  executionId: string;
  root: 'research' | 'runtime';
  path: string;
  provenance: ComputationLog['files'][number]['provenance'];
};
// Issue 28 B06: one public computation log's readable view. `accepted` means the service accepted this
// execution's returned result: it appends `full_output` evidence only for an accepted completion, for every
// task kind. Otherwise the captures are recovered, unaccepted file evidence.
export type ExportExecution = {
  taskId: string;
  executionId: string;
  log: { id: string; sha256: string; byteLength: number };
  accepted: boolean;
  fileAccounting: ComputationLog['fileAccounting'] | null;
  omittedFiles: ComputationLog['omittedFiles'];
  files: {
    path: string;
    artifact: { id: string; sha256: string; byteLength: number };
    provenance: ExportCapture['provenance'];
  }[];
};
const quoted = (text: string) =>
  JSON.stringify(text).replace(
    /[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
  );

/** Only the service's computation_log inventory kind can classify captures; arbitrary research JSON cannot. */
export async function exportComputation(transfer: EvidenceTransfer, inventory: Inventory) {
  const captures = new Map<string, ExportCapture[]>();
  const summaries: { relativePath: string; bytes: Buffer }[] = [];
  const executions: ExportExecution[] = [];
  for (const entry of inventory.entries) {
    if (entry.kind !== 'computation_log') continue;
    // A go-v1.9 v4 capture log may be up to 80 MiB and a go-v1.8 v3 log up to 64 MiB; earlier formats keep 16 MiB
    // (each checked against its own format after parsing).
    if (!entry.executionId || entry.purpose !== 'research_output' || entry.artifact.byteLength > computationLogV4Bytes)
      throw new ExportInventoryError('Invalid computation inventory binding');
    const file = inventory.files[entry.artifact.id];
    if (!file || file.sha256 !== entry.artifact.sha256 || file.byteLength !== entry.artifact.byteLength)
      throw new ExportInventoryError('Missing computation bytes');
    const bytes = await transfer.store.read(file);
    if ((await transportBytesDigest(bytes)) !== entry.artifact.sha256)
      throw new ExportInventoryError('Changed computation bytes');
    let log: ComputationLog;
    try {
      log = computationLogSchema.parse(
        JSON.parse(new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes))
      );
    } catch {
      throw new ExportInventoryError('Invalid computation log');
    }
    if (canonicalTransportJson(log) !== bytes.toString('utf8'))
      throw new ExportInventoryError('Noncanonical computation log');
    if (
      (log.format === 'computation-log-v3' && bytes.length > computationLogV3Bytes) ||
      (log.format !== 'computation-log-v3' && log.format !== 'computation-log-v4' && bytes.length > computationLogBytes)
    )
      throw new ExportInventoryError('Invalid computation inventory binding');
    const bound = (ref: { id: string; sha256: string; byteLength: number }) => {
      if (
        !inventory.entries.some(
          (item) =>
            item.kind !== 'snapshot' &&
            item.taskId === entry.taskId &&
            item.executionId === entry.executionId &&
            item.purpose === 'research_output' &&
            canonicalTransportJson(item.artifact) === canonicalTransportJson(ref)
        )
      )
        throw new ExportInventoryError('Foreign computation reference');
      const retained = inventory.files[ref.id];
      if (!retained || retained.sha256 !== ref.sha256 || retained.byteLength !== ref.byteLength)
        throw new ExportInventoryError('Missing computation reference');
    };
    executions.push({
      taskId: entry.taskId,
      executionId: entry.executionId,
      log: entry.artifact,
      accepted: inventory.entries.some(
        (item) => item.kind === 'full_output' && item.taskId === entry.taskId && item.executionId === entry.executionId
      ),
      fileAccounting: log.fileAccounting ?? null,
      omittedFiles: log.omittedFiles,
      files: log.files.map((file) => ({ path: file.path, artifact: file.artifact, provenance: file.provenance })),
    });
    for (const capture of log.files) {
      bound(capture.artifact);
      if (!capture.provenance) continue; // Legacy paths alone do not establish a runtime root.
      const values = captures.get(capture.artifact.id) ?? [];
      values.push({
        taskId: entry.taskId,
        executionId: entry.executionId,
        root: capture.provenance.root,
        path: capture.path,
        provenance: capture.provenance,
      });
      captures.set(capture.artifact.id, values);
    }
    const lines = [
      `Task ${entry.taskId}; execution ${entry.executionId}.`,
      `Public computation log: artifact ${entry.artifact.id}; SHA-256 ${entry.artifact.sha256}.`,
      `Retained commands: ${log.commands.length}; omitted commands: ${log.omittedCommands}.`,
      'Final capture is not proof of which file bytes executed. Unknown durations are not zero or a total.',
      'Public command hashes describe the complete public text before display truncation; private original command identities may differ after host-path tokenization.',
      `Complete command text, when retained, is in this account's private raw captures for execution ${entry.executionId}. Inspect that authorized archive; the bounded log does not certify full-text availability.`,
      '',
    ];
    for (const command of log.commands) {
      for (const ref of Object.values(command.output)) bound(ref);
      lines.push(
        `Command ${command.sequence}: ${command.commandTruncated ? 'TRUNCATED display prefix' : 'complete recorded display'}.`,
        quoted(command.command),
        `Complete public command identity (host paths tokenized): ${command.commandBytes} bytes; SHA-256 ${command.commandSha256}.`,
        `Duration: ${command.durationMs === null ? 'unknown' : `${command.durationMs} ms`}; exit code: ${command.exitCode ?? 'unknown'}.`,
        `Output ${command.truncated ? 'is truncated' : 'has no reported truncation'}; retained public artifacts: ${Object.values(
          command.output
        )
          .map((ref) => ref.id)
          .join(', ')}.`,
        ''
      );
    }
    summaries.push({
      relativePath: `.ch/commands/${entry.executionId}-${entry.artifact.sha256}.txt`,
      bytes: Buffer.from(lines.join('\n')),
    });
  }
  return { captures, summaries, executions };
}

type ViewFile = ExportExecution['files'][number];
/**
 * Issue 28 B06: which captures of one execution get a readable copy at their original path. A capture already
 * in the accepted result is not duplicated: a snapshot entry bound to this log and capture path (`bind:`
 * keys) selects it whatever its artifact ID; an entry without capture provenance falls back to byte identity
 * (`bytes:` keys), so an unrelated capture is never hidden by a bound selection of other bytes. Legacy captures without provenance, controlled names and any capture whose path would also be
 * a directory of another (public host-path aliases can produce `file-001` and `file-001/x`) keep only their
 * artifact-ID file, so a valid inventory can always be published.
 */
export function readableCaptures(
  execution: ExportExecution,
  selected: ReadonlySet<string>,
  controlled: (path: string) => boolean
) {
  let legacy = 0,
    inResult = 0,
    withheld = 0,
    unnamed = 0;
  const candidates: (ViewFile & { provenance: NonNullable<ViewFile['provenance']> })[] = [];
  for (const file of execution.files) {
    if (!file.provenance) legacy++;
    else if (
      selected.has(`bind:${execution.log.id}:${file.path}`) ||
      selected.has(`bytes:${file.artifact.sha256}:${file.artifact.byteLength}`)
    )
      inResult++;
    // A case-insensitive destination can open a Unicode case variant (`AGENTſ.md`) as a control file:
    // check the transport-folded spelling too, as selected snapshot paths already must.
    else if (controlled(file.path) || controlled(transportPathKey(file.path))) withheld++;
    else candidates.push({ ...file, provenance: file.provenance });
  }
  const top = (file: (typeof candidates)[number]) => (file.provenance.root === 'runtime' ? 'runtime' : 'research');
  const ancestors = new Set<string>();
  for (const file of candidates) {
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i++)
      ancestors.add(`${top(file)}:${transportPathKey(parts.slice(0, i).join('/'))}`);
  }
  const named = candidates.filter((file) => {
    const blocked = ancestors.has(`${top(file)}:${transportPathKey(file.path)}`);
    if (blocked) unnamed++;
    return !blocked;
  });
  return { named: named.map((file) => ({ ...file, top: top(file) })), legacy, inResult, withheld, unnamed };
}
