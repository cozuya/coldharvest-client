// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.56 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.56',
  commit: 'abb8fabcc52acb3435e77024bc0c82ec8cb8c728',
  tree: '905977468054a89ba7cba5b5b09cc0f75b69a754',
  artifact: 'vendor/coldharvest-contracts-go-v2.56.tgz',
  sha256: '26e9a67e21442f7bc6135f0307fc837bcb174eaa14db0ed99d970f350adf8a8f',
  bytes: 777926,
  inputDigest: '2c1f1028c32900a4249d864e2086dfe79d14352e475b53746619f343a939bcd8',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
