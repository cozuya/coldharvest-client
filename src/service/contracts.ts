// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.81 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.81',
  commit: '7effe8322f81d32419b28f45a46cc4b2bed774cc',
  tree: '20c8bf6bc145c869188d6836c587ab03a392137b',
  artifact: 'vendor/coldharvest-contracts-go-v2.81.tgz',
  sha256: 'fb5bcec23636ae95c201198cf5e9dfe542b4a1ebc67c5e502aab78768046001c',
  bytes: 867879,
  inputDigest: '75348399a9e97caafb2fd13a4707919abb2b48c22ab35fe5bbdcd53f6599c0b8',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
