// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.77 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.77',
  commit: '553ead55850e1f1fd5fbbeec08a222a79715c107',
  tree: '39070f1163f4652c5c36e4f1b59cef90fd208c90',
  artifact: 'vendor/coldharvest-contracts-go-v2.77.tgz',
  sha256: 'd3bc982b29c1de6fa54dbce27508b6b628cc254a1bed33d19095be07c357329b',
  bytes: 854203,
  inputDigest: 'cc5a3707c6ffeb1cb3dc6676004ecc3c113ed8e5499728c7c6c433a0996bff0d',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
