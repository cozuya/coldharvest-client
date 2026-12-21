// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.68 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.68',
  commit: 'ee24186da413fd23287b1eddd3d5bbc81fe66f98',
  tree: '2611ffe92c8664d09ddced03145aeeaf3335001f',
  artifact: 'vendor/coldharvest-contracts-go-v2.68.tgz',
  sha256: 'feb8231d933b97b7078e58b62aafa858a4f0e0df2594b56cf4fc77bf47445a76',
  bytes: 820880,
  inputDigest: 'ae96b35d64d1160d64a6f7f152664639ce591c41a7657c50a1c7b124b0ca2919',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
