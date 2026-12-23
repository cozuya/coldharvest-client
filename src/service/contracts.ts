// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.79 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.79',
  commit: '4d4ba7509bf34f90816d1b7dedd39ed368bd81d8',
  tree: 'debad62dcebaa81f66a6530564b614c4c246157a',
  artifact: 'vendor/coldharvest-contracts-go-v2.79.tgz',
  sha256: 'e72184213f2ad61b2ece49d7d7234518caa95ad028c42781cc430ba788969fa8',
  bytes: 857904,
  inputDigest: 'c0f347e5da6d30ed54c13ca5f9402b618500c96c9fb1efa8065f8baafdbf8dc0',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
