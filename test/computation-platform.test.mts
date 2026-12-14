import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWsl1Kernel, supportsNativeComputation } from '../src/providers/computation-platform.ts';

test('#58: solve hosts are native Linux, WSL2 and Apple silicon macOS; WSL1 is refused by its kernel release', () => {
  const hosts: [NodeJS.Platform, string, string, boolean][] = [
    ['linux', 'x64', '6.8.0-45-generic', true],
    ['linux', 'arm64', '6.1.0-rpi7-rpi-v8', true],
    ['linux', 'x64', '5.15.153.1-microsoft-standard-WSL2', true],
    ['linux', 'x64', '6.18.58.1-microsoft-standard-WSL2', true],
    ['linux', 'x64', '4.4.0-19041-Microsoft', false],
    ['linux', 'x64', '4.4.0-22621-Microsoft', false],
    ['darwin', 'arm64', '24.1.0', true],
    ['darwin', 'x64', '24.1.0', false],
    ['win32', 'x64', '10.0.22631', false],
    ['freebsd', 'x64', '14.1-RELEASE', false],
  ];
  for (const [platform, arch, release, supported] of hosts)
    assert.equal(supportsNativeComputation(platform, arch, release), supported, `${platform} ${arch} ${release}`);
  assert.equal(isWsl1Kernel('4.4.0-19041-Microsoft'), true);
  assert.equal(isWsl1Kernel('5.15.153.1-microsoft-standard-WSL2'), false);
  assert.equal(isWsl1Kernel('6.8.0-45-generic'), false);
});
