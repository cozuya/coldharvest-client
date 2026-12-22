// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.74 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.74',
  commit: '26dbe5b1b2422a9154c6f0f281fbbc3199c6a75a',
  tree: '924d8bbc7c6fca4b1d0292ae0e0f96b687939be6',
  artifact: 'vendor/coldharvest-contracts-go-v2.74.tgz',
  sha256: '347093e57f484c9da8e8b47ba478f981b5a8e83cfc2c432e26fd994d164c6d83',
  bytes: 838174,
  inputDigest: '387f1ba8fee9e26fd917a017697e52a91fafbe75a1a4f14daac73e34231b395b',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
