import { createHash } from 'node:crypto';

// Dependency revisions from the Eulerian fixture at d5116f9bb86f574a68d01d0b43837d6924309b11.
const lock = {
  version: '1.3.0',
  packagesDir: '.lake/packages',
  packages: [
    {
      url: 'https://github.com/leanprover-community/mathlib4.git',
      type: 'git',
      subDir: null,
      scope: '',
      rev: '56a005855ea17e0b0958f73ec801ae140b0a1679',
      name: 'mathlib',
      manifestFile: 'lake-manifest.json',
      inputRev: '56a005855ea17e0b0958f73ec801ae140b0a1679',
      inherited: false,
      configFile: 'lakefile.lean',
    },
    {
      url: 'https://github.com/leanprover-community/plausible',
      type: 'git',
      subDir: null,
      scope: 'leanprover-community',
      rev: 'dfa4f38190d07c37e315953e08b90fe2d95b3c24',
      name: 'plausible',
      manifestFile: 'lake-manifest.json',
      inputRev: 'main',
      inherited: true,
      configFile: 'lakefile.toml',
    },
    {
      url: 'https://github.com/leanprover-community/LeanSearchClient',
      type: 'git',
      subDir: null,
      scope: 'leanprover-community',
      rev: 'd6b4c7be5be75ec4917c873ac50c756dc1436372',
      name: 'LeanSearchClient',
      manifestFile: 'lake-manifest.json',
      inputRev: 'main',
      inherited: true,
      configFile: 'lakefile.toml',
    },
    {
      url: 'https://github.com/leanprover-community/import-graph',
      type: 'git',
      subDir: null,
      scope: 'leanprover-community',
      rev: 'a41f0e9a4dea23188ea9cc1c41ac9f8bbafe0b93',
      name: 'importGraph',
      manifestFile: 'lake-manifest.json',
      inputRev: 'main',
      inherited: true,
      configFile: 'lakefile.toml',
    },
    {
      url: 'https://github.com/leanprover-community/ProofWidgets4',
      type: 'git',
      subDir: null,
      scope: 'leanprover-community',
      rev: 'df72b022e558978a1c50264cfc4d7fec86fa8e04',
      name: 'proofwidgets',
      manifestFile: 'lake-manifest.json',
      inputRev: 'main',
      inherited: true,
      configFile: 'lakefile.lean',
    },
    {
      url: 'https://github.com/leanprover-community/aesop',
      type: 'git',
      subDir: null,
      scope: 'leanprover-community',
      rev: '4a174c490d8707121c4a9290800489f105d85e07',
      name: 'aesop',
      manifestFile: 'lake-manifest.json',
      inputRev: 'master',
      inherited: true,
      configFile: 'lakefile.toml',
    },
    {
      url: 'https://github.com/leanprover-community/quote4',
      type: 'git',
      subDir: null,
      scope: 'leanprover-community',
      rev: 'dce0ad79c486cb1fb504af04f953c3466b0c6db8',
      name: 'Qq',
      manifestFile: 'lake-manifest.json',
      inputRev: 'master',
      inherited: true,
      configFile: 'lakefile.toml',
    },
    {
      url: 'https://github.com/leanprover-community/batteries',
      type: 'git',
      subDir: null,
      scope: 'leanprover-community',
      rev: '66e469188fe07963e5cf666c7d4433f45b8131c5',
      name: 'batteries',
      manifestFile: 'lake-manifest.json',
      inputRev: 'main',
      inherited: true,
      configFile: 'lakefile.toml',
    },
    {
      url: 'https://github.com/leanprover/lean4-cli',
      type: 'git',
      subDir: null,
      scope: 'leanprover',
      rev: 'c24fe6078c630e89b489bffe59b3e20ac30d12c8',
      name: 'Cli',
      manifestFile: 'lake-manifest.json',
      inputRev: 'v4.35.0',
      inherited: true,
      configFile: 'lakefile.toml',
    },
  ],
  name: 'coldharvestVerification',
  lakeDir: '.lake',
  fixedToolchain: false,
} as const;

export const verificationCompiledSuffixes = [
  '.olean',
  '.olean.server',
  '.olean.private',
  '.ilean',
  '.ir',
  '.ir.sig',
  '.trace',
];
export const verificationDependencies = lock.packages;
export const verificationLeanPin = Object.freeze({
  version: '4.35.0',
  commit: 'eb6cafb7290e8bd5f2937522d8d804f58f02bafc',
  directory: 'lean-4.35.0-linux',
  platform: 'linux',
  arch: 'x64',
  asset: {
    url: 'https://github.com/leanprover/lean4/releases/download/v4.35.0/lean-4.35.0-linux.tar.zst',
    sha256: '7289597a44543246c9227b8cae501767e095ce17f6d448b95fc4a8dc97268f6d',
    byteLength: 594481375,
  },
  files: {
    'bin/lean': 'bf8d54e4714cc4b03d3f6bb34c83b7202b87e49c8bfcbff6895c085bb90ceb38',
    'bin/lake': '8ba83c98f76562d03b8dbc33f1057151ba6cbb121679dde76b2260ccc90495e1',
    'bin/leanchecker': '12c38901cdbfab178f1bf6145dd30012e9a3b2c11ca695292a5884fa3cbaddb6',
    'bin/leantar': '06d613dffd2a6fd996b095bfd835c2bb720886f9eb7e13ed2adddd7df4507bf3',
    'lib/lean/libInit_shared.so': '7831b707e868cee76c353d26649fbd8981b2f4d7e0329af55bbf4fa9e0c69350',
    'lib/lean/libleanshared.so': 'efef27df56f2197139afe12f1a2b63913a05f1aba81ce88824c44100431ed8c4',
    'lib/lean/libleanshared_1.so': '691bf49d9e542a15808fad9d1f8c5df45860166f77efa57961b5335e65a3a0ed',
    'lib/lean/libleanshared_2.so': '141cbfdb3bc2016cd68e0bebc2e5494818213b462ed985afa6d975d4872fb8ec',
    'lib/lean/libLake_shared.so': 'd68867df340056b40726fde3939a9d2021901cc6944f971dd6a6a778bd9ea25b',
  },
});
export const verificationMacLeanPin = Object.freeze({
  version: verificationLeanPin.version,
  commit: verificationLeanPin.commit,
  directory: 'lean-4.35.0-darwin_aarch64',
  platform: 'darwin',
  arch: 'arm64',
  asset: {
    url: 'https://github.com/leanprover/lean4/releases/download/v4.35.0/lean-4.35.0-darwin_aarch64.tar.zst',
    sha256: 'c0c6f34f35ba1dcc5c4a5fd106fefab9eb5e8469712624dd2c868d51b63177c2',
    byteLength: 570422530,
  },
  files: {
    'bin/lean': 'd1d9c26a539f54fe839d2aa7760bf1ac1dd76a30b26e2c9684bebf2900038fcf',
    'bin/lake': 'd2d63c80ca10bd2cc9557d11d59221b95c6eefb078c9652a11ef887ab8a068a5',
    'bin/leanchecker': 'd70e645ea2b0e597d0ff4cf67aa0c268483fac0b5b2b991ca2d4cd7fb78ab73c',
    'bin/leantar': '97ddd119805f7d020bb823f818140b078eb37057b1b53174899c0d9aff0ea6c7',
    'lib/lean/libInit_shared.dylib': 'b788cf0d038e33afe699fa994c52bcee3bf072d84ac71901739d870369ec318b',
    'lib/lean/libleanshared.dylib': 'cd332259fb604bf910288efdbf6f840dc35e00972a7df13aea2b717dacf8cddb',
    'lib/lean/libleanshared_1.dylib': '2a10216dd8fd3dadae11dbbe4863162db13eaaf3cecfa82a691bb22cbf062f2a',
    'lib/lean/libleanshared_2.dylib': '7e5de27f8138151784f77cdfb9ea1f630cf32d36e8fe6acdc862bba51a65d566',
    'lib/lean/libLake_shared.dylib': '43e2aa2877eccaeb9d57a6d01b5947e02b71070e99099939a07bfad113bab270',
  },
});
export const verificationMacMemory = Object.freeze({
  method: 'launchd-coalition-sampled-physical-footprint',
  maxBytes: 16 * 1024 ** 3,
  intervalMs: 100,
});
export type VerificationLeanPin = typeof verificationLeanPin | typeof verificationMacLeanPin;
export function verificationLeanPinFor(platform: string, arch: string): VerificationLeanPin | undefined {
  return [verificationLeanPin, verificationMacLeanPin].find((pin) => pin.platform === platform && pin.arch === arch);
}
export const verificationMathlibPin = Object.freeze({
  revision: lock.packages[0].rev,
  cacheEntries: 9031,
  cacheFile: 'mathlib/.lake/build/lib/lean/Mathlib/Data/Nat/Basic.olean',
  cacheSha256: '8bc6f4e85fb9cf8404df1d5a98cc67be9ab1cc0a7be81d39b40abbf99ef76abe',
});
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const manifest = Buffer.from(JSON.stringify(lock, null, 2) + '\n');
const packageFile = Buffer.from(`name = "${lock.name}"
version = "0.1.0"
defaultTargets = ["Verification"]

[leanOptions]
autoImplicit = false

[[require]]
name = "mathlib"
git = "${lock.packages[0].url}"
rev = "${verificationMathlibPin.revision}"

[[lean_lib]]
name = "Verification"
`);
// Direct compilation in proof scratch uses the project option above and the final build’s warning policy.
export const verificationScratchThreads = '--threads=2';
export const verificationScratchFlags = [
  verificationScratchThreads,
  '-DautoImplicit=false',
  '-DwarningAsError=true',
] as const;
export function verificationToolchainFile(packageSha256: string, pin: VerificationLeanPin = verificationLeanPin) {
  return Buffer.from(
    JSON.stringify(
      {
        format: 'coldharvest-lean-toolchain-v1',
        lean: pin,
        ...(pin.platform === 'darwin' && { memory: verificationMacMemory }),
        mathlib: { ...verificationMathlibPin, manifestSha256: sha256(manifest) },
        packageSha256,
      },
      null,
      2
    ) + '\n'
  );
}

export const verificationPinFiles = Object.freeze({
  'lean-toolchain': Buffer.from(`leanprover/lean4:v${verificationLeanPin.version}\n`),
  'lakefile.toml': packageFile,
  'lake-manifest.json': manifest,
  'TOOLCHAIN.json': verificationToolchainFile(sha256(packageFile)),
});

export function verificationPinFilesFor(pin: VerificationLeanPin = verificationLeanPin) {
  return pin.platform === 'linux'
    ? verificationPinFiles
    : { ...verificationPinFiles, 'TOOLCHAIN.json': verificationToolchainFile(sha256(packageFile), pin) };
}
