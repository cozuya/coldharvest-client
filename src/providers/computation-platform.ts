import os from 'node:os';

/**
 * #58: WSL1 reports `linux` like WSL2 but has none of the Linux namespaces the native sandbox needs. Its kernel
 * release ends in `-Microsoft` (for example `4.4.0-19041-Microsoft`); WSL2's own kernel says
 * `microsoft-standard-WSL2`, and a native Linux kernel says neither.
 */
export function isWsl1Kernel(release: string): boolean {
  return /-Microsoft$/u.test(release);
}

// A positive platform match still requires each adapter's local sandbox readiness check.
export function supportsNativeComputation(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  release: string = os.release()
): boolean {
  return (platform === 'linux' && !isWsl1Kernel(release)) || (platform === 'darwin' && arch === 'arm64');
}
export const nativeComputationPlatforms = 'Linux, WSL2, or Apple silicon macOS';
/** #58: the one step that makes a WSL1 distribution a supported host. */
export const wsl1Conversion = 'This is WSL1. Convert the distribution with wsl --set-version <distro> 2.';
