// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.76 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.76',
  commit: 'ca1ad33db58d8fece4b16aad9c4d93ef91dccd43',
  tree: '8f7e59d242c94d98a6a86de27d96de3f8bcd4cbc',
  artifact: 'vendor/coldharvest-contracts-go-v2.76.tgz',
  sha256: '78336ca88416134a2d81bf0b1212c11c12a041dcf5a6efc786d5ee32f62c1eaa',
  bytes: 849237,
  inputDigest: '4f8f8ec2c18fab3bd49dd550217ee6041752dcd190c7874a7811de3b14c5768e',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
