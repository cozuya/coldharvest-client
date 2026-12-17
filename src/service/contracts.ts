// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.62 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.62',
  commit: '6eb33a1533a56be69660f39751d11804203b8f5e',
  tree: '650a1f4aaf99afbdcddbccebac4e20cfdf3310e9',
  artifact: 'vendor/coldharvest-contracts-go-v2.62.tgz',
  sha256: 'e1df6e38c18a64cf2705e25055cb0dabfc4adbbec9849fa8f5af4ed4cf92ce10',
  bytes: 799143,
  inputDigest: '32e0490970e11624ba10897a321d50e8a7aac7950816120b7ddadbe96331e19e',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
