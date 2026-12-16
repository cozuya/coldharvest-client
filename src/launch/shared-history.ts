import * as contract from '@coldharvest/contracts/go-v2';

/** A resumed workflow can predate the client's pin. Only new plans can use shared human suggestions. */
export function sharesRunHistory(revision: unknown = contract.researchContractRevision): boolean {
  return (
    'supportsPriorHints' in contract &&
    typeof contract.supportsPriorHints === 'function' &&
    contract.supportsPriorHints(revision)
  );
}
