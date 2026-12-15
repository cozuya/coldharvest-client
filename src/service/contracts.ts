// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.58 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.58',
  commit: '0ca0e92a62cb2bb3f6f8dc4459dda47ca34e5678',
  tree: '8a3c30ee1b5128b04987c4e178c122961e8755b2',
  artifact: 'vendor/coldharvest-contracts-go-v2.58.tgz',
  sha256: '8f1bd3d83b260d4436e046dafcbf1f54c3d5c0bde5b1fe08c10f111f776199be',
  bytes: 791888,
  inputDigest: 'b3a6f388391ce7bc05fa44f3e639c6c51321fc1ffdf418f9ea87ead02fac4e71',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
