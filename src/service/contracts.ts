// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.61 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.61',
  commit: 'e2d035331245d3e192e85687d5b011b03cd47fb0',
  tree: '1222560c5c3785276f3bee4682239a715956d71a',
  artifact: 'vendor/coldharvest-contracts-go-v2.61.tgz',
  sha256: '24d369c6b99d7c1acec6d37f27e0ef41793841f11566df19c24e85db17679ea6',
  bytes: 797858,
  inputDigest: '788f5af967a1a510da26fda7b8253f48d7bb9eca8c2bba376a747ff6bbf779a7',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
