// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.64 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.64',
  commit: 'c9b9b1e73f81f3a46c664ce25f712c95855678be',
  tree: 'bafa95220eccfadc74510f031143d635727f450f',
  artifact: 'vendor/coldharvest-contracts-go-v2.64.tgz',
  sha256: '4edc41a24ab7d3508720a49421773049e930ca4d8f920d2adfe65dbe39698c0c',
  bytes: 809105,
  inputDigest: '04817198d3916e13350b2e177db42f163d82ff9f24853a000cec89f7d76c2c82',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
