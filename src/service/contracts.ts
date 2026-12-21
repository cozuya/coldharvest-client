// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.67 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.67',
  commit: 'd33845f32b8e5484b8d0baca2844fef3ced79b25',
  tree: '01876eb3fae5f2351a4ca6228c45049d40869704',
  artifact: 'vendor/coldharvest-contracts-go-v2.67.tgz',
  sha256: 'be3fc42b079e421390c16a8493baa2ec53a9a07523451af4e6385e9ff45e3630',
  bytes: 819896,
  inputDigest: '9207dc8d86cf15615277ad15625268744b4c2fe868012ad42937bdb1bb3c13f7',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
