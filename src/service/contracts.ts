// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.72 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.72',
  commit: '61c78875f6a7a52297ac96b8854424b0b15a0ca7',
  tree: 'e9d526bf7c72a8bb35677ce119f6aad23a9e20f8',
  artifact: 'vendor/coldharvest-contracts-go-v2.72.tgz',
  sha256: '6b74edc9952177f2322315e961267012d706db14304da093ebdfaeec6ebba28a',
  bytes: 826789,
  inputDigest: 'ea9571f8c7bcceda459b7c3679455e48c1551f475751876587660d2d87118036',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
