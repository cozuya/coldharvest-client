import { verificationCommandLog, type VerificationCommandRun } from './verification-runner.ts';

/** Keep the export bound by the kernel-log artifact in historical go-v2 manifests. */
export function verifiedKernelLog(replay: VerificationCommandRun, exportSha256?: string) {
  const log = verificationCommandLog(replay);
  if (!exportSha256) return log;
  return Buffer.concat([
    log,
    Buffer.from(JSON.stringify({ format: 'coldharvest-verified-export-v1', exportSha256 }) + '\n'),
  ]);
}
