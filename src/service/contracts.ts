// Provenance only: schemas, limits and protocol semantics come from the server-owned package.
// The go-v2.59 package also carries the frozen go-v1 module (byte-identical to go-v1.10), which the
// retained go-v1 code paths import until they are replaced.
export const CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v2.59',
  commit: '36645eb303a337fbd442e8faca8455c1ff993d10',
  tree: '5e22ec4dbfb570ed13789ab3b7f8429664bb05df',
  artifact: 'vendor/coldharvest-contracts-go-v2.59.tgz',
  sha256: '3f67efe1519c907bcefe4e9d64ae0ad19ded7299a33562eaaec2c5a57b492e22',
  bytes: 793325,
  inputDigest: 'b613a4b0c452726b3bc240f26a950849f101905f23b2c3373ed4a763712fce89',
});
/** The last go-v1 artifact. Its go-v1 module is the one the current package ships. */
export const LEGACY_CONTRACT_SOURCE = Object.freeze({
  revision: 'go-v1.10',
  commit: '6d6981e47d028c904b39008dd0a3543e927cb4f3',
  artifact: 'vendor/coldharvest-contracts-go-v1.10.tgz',
  sha256: '59621cd05d072c45e533aa2c79915e4907f1a4f195657204a6975629cade7b6a',
  bytes: 551686,
});
