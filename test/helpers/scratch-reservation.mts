// Source and installed provider emulators use the real reservation algorithm with a
// disposable registry and modeled capacity. Multiple lanes in one fixture share it.
import path from 'node:path';
import { hostReserveBytes, reserveScratchSpace } from '../../src/providers/scratch-space.ts';

export function fixtureReservation(
  directory: string,
  reserve = reserveScratchSpace,
  scratchHeadroom?: number
): typeof reserveScratchSpace {
  return (_registry, roots, pinned, evidence) =>
    reserve(path.join(directory, 'scratch-reservations'), roots, pinned, evidence, async (root) =>
      root === roots.research && scratchHeadroom !== undefined
        ? { device: 'small-scratch-volume', available: hostReserveBytes + scratchHeadroom }
        : { device: 'fixture-volume', available: 128 * 1024 ** 3 }
    );
}
