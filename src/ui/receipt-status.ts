import type { ServiceError } from '../service/messages.ts';

// Only a validated code is shown; backend text and request identities stay private.
export function receiptStatus(error: ServiceError): string | null {
  if (error.operation !== 'complete' && error.operation !== 'failure') return null;
  const code = error.code;
  return `Evidence acknowledgment ${code === 'CONTENT_CONFLICT' ? 'was rejected' : 'remains unconfirmed'} (${code}). Retained receipts and files still need reconciliation; preserve the local evidence.`;
}
