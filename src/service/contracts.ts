// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.78 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.78',
  commit: 'f6c89db6d56c53f3a01f827600855e00d5277e03',
  tree: '526db640cccedc5f18a7ef4e0c0b58a3df0f9cd9',
  artifact: 'vendor/coldharvest-contracts-go-v2.78.tgz',
  sha256: 'ef528235c0330a913640af2acac09826a79b911f82342b85f8edb0bff9757c40',
  bytes: 856485,
  inputDigest: '2b89adfd8e999535a3cf9d4fc835b066fc4c8ae8401bb446cd67a4638dae8daf',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
