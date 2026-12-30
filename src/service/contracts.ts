// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.83 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.83',
  commit: '5a3e3147c126d179482eabd7ee250e06d0750fc1',
  tree: 'dffadbeaa5b0d77613be089088919f024bd55dc5',
  artifact: 'vendor/coldharvest-contracts-go-v2.83.tgz',
  sha256: '583cf1813a1ffbac72532b003089e68af262501af09067e551b7376bad5b70ce',
  bytes: 874194,
  inputDigest: 'd7b33a6a2f21f17990f882a700c215786026dddc42c716f551bfe3dbf66c01c2',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
