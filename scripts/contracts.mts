import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { researchContractRevision as legacyRevision } from '@coldharvest/contracts/go-v1';
import { researchContractRevision } from '@coldharvest/contracts/go-v2';
import { CONTRACT_SOURCE, LEGACY_CONTRACT_SOURCE } from '../src/service/contracts.ts';

// Builds fail before emitting code if the accepted contract artifact or installed revision drifts.
export function checkContract(root: string): void {
  const bytes = readFileSync(path.join(root, CONTRACT_SOURCE.artifact));
  const receipt = JSON.parse(readFileSync(path.join(root, 'vendor/contracts-source.json'), 'utf8'));
  if (
    receipt.revision !== CONTRACT_SOURCE.revision ||
    receipt.artifact !== path.basename(CONTRACT_SOURCE.artifact) ||
    receipt.sourceCommit !== CONTRACT_SOURCE.commit ||
    receipt.sourceTree !== CONTRACT_SOURCE.tree ||
    receipt.inputDigest !== CONTRACT_SOURCE.inputDigest ||
    receipt.artifactSha256 !== CONTRACT_SOURCE.sha256 ||
    receipt.artifactBytes !== CONTRACT_SOURCE.bytes ||
    bytes.length !== CONTRACT_SOURCE.bytes ||
    createHash('sha256').update(bytes).digest('hex') !== CONTRACT_SOURCE.sha256 ||
    researchContractRevision !== CONTRACT_SOURCE.revision ||
    legacyRevision !== LEGACY_CONTRACT_SOURCE.revision
  )
    throw new Error('The pinned backend contract does not match its accepted source receipt.');
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest.dependencies['@coldharvest/contracts'] !== `file:${CONTRACT_SOURCE.artifact}`)
    throw new Error('The backend contract must use the pinned local artifact.');
}
