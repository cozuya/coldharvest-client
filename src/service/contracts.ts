// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.65 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.65',
  commit: '62d64795d2222d13cb71b5cfa5d160365b1adf11',
  tree: 'ab834810b8abc5aaaebc320166177b1422fe0377',
  artifact: 'vendor/coldharvest-contracts-go-v2.65.tgz',
  sha256: 'f914a0183b77f1789fce48c4f6b8bfa2e51ccc9c209382cadc815646aea4c8cc',
  bytes: 809346,
  inputDigest: '47bf8dc47cdd1deb1ce671ef332a4869b8762632107aa0a0c064cafc098ea20f',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
