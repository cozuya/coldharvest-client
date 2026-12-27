// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.82 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.82',
  commit: 'f53a54d986b5a4c422fa855ae03ee8ca47d48612',
  tree: '872767496ecfd4dbfe8bef83954225e51177a9a3',
  artifact: 'vendor/coldharvest-contracts-go-v2.82.tgz',
  sha256: 'fa7c7a36c33187f7cf32ffa49cd8cc84d86a1a50f2101bc0d085648a8ab62714',
  bytes: 870939,
  inputDigest: '848418738543a144c4783ebb8f36fdb6749f59d5ea9714b21feaf5f06b0f760e',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
