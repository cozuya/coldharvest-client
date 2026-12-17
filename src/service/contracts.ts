// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.63 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.63',
  commit: '113fc248ffbfdfecd61c15e0d53a35e980847d3b',
  tree: 'b7946883b92b99cb7fe157baa1966572f3ba4664',
  artifact: 'vendor/coldharvest-contracts-go-v2.63.tgz',
  sha256: 'e3982256d1c9a4a18b4e96a8d05abc4f9929b0deab4473d3996f3c6c899ffd3f',
  bytes: 800267,
  inputDigest: '2d65002bc05eef986492d6f1ef2daa963d981e80b0abd06ce50655b01ade7614',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
