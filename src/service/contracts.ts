// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.73 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.73',
  commit: '3a3f69fe32de89b304bb72811661c6595bd6741d',
  tree: '3a6a7611348fa51fbe168d142d32a83ba78e209c',
  artifact: 'vendor/coldharvest-contracts-go-v2.73.tgz',
  sha256: 'bec82bf7d59fbbfd36cda1afa3391988646fba7daac85f548b9eca5ebf39f722',
  bytes: 827688,
  inputDigest: '75ccb5591929a78078a8896290f50b9e81388d1fc90545c6dbd4c8571a359372',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
