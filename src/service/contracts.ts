// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.70 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.70',
  commit: '2231546aaab528ab8f447def1b7ae3bc83e9da0a',
  tree: 'af94bb4ebb5a94486c55b68f90107695f92851b6',
  artifact: 'vendor/coldharvest-contracts-go-v2.70.tgz',
  sha256: '65b0c042e12252e0b3d49456db8edcba92da78b540106fc3968be335a43081cb',
  bytes: 824916,
  inputDigest: 'a688446adc09dc25402d831f9e4442082fb2c7ea7f8ab853dc16ad4218b5a690',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
