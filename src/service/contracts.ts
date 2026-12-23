// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.75 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.75',
  commit: '3c9fefc5638369f9ba84843194f86809495bbf71',
  tree: 'af91fe06d6abeaaa296a8038ebd956bf15dda509',
  artifact: 'vendor/coldharvest-contracts-go-v2.75.tgz',
  sha256: '54fddae240b281241a77f27cf433df618efd6092fba5d974562b65086f46f0a8',
  bytes: 842508,
  inputDigest: '43bca26aa6c7e90dffcfca603987c4ef226e92f08b3d08315daa08789da9bc59',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
