// The local submit server can check proposed tool inputs without receiving the provider key.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { containsDecodedText } from './private-text.ts';
import { readPrivate } from './storage.ts';

interface Fingerprint {
  length: number;
  rolling: number;
  digest: string;
}
const file = (directory: string) => path.join(directory, '.native-session', 'credential-fingerprint.json');
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const advance = (hash: number, code: number) => (Math.imul(hash, 31) + code) >>> 0;

export async function writeCredentialFingerprint(directory: string, key: string) {
  let rolling = 0;
  for (let i = 0; i < key.length; i++) rolling = advance(rolling, key.charCodeAt(i));
  await writeFile(file(directory), JSON.stringify({ length: key.length, rolling, digest: digest(key) }), {
    flag: 'wx',
    mode: 0o600,
  });
}

export function credentialCheck(directory: string): (text: string) => boolean {
  return checkFingerprint(readFileSync(file(directory), 'utf8'));
}

/** Receipt recovery must validate the private session directory and file before using its fingerprint. */
export async function privateCredentialCheck(directory: string): Promise<(text: string) => boolean> {
  return checkFingerprint(await readPrivate(path.dirname(file(directory)), path.basename(file(directory)), 1024));
}

function checkFingerprint(contents: string): (text: string) => boolean {
  const saved: Fingerprint = JSON.parse(contents);
  if (
    !Number.isSafeInteger(saved.length) ||
    saved.length < 1 ||
    saved.length > 8192 ||
    !Number.isSafeInteger(saved.rolling) ||
    saved.rolling !== saved.rolling >>> 0 ||
    !/^[0-9a-f]{64}$/u.test(saved.digest)
  )
    throw new Error('Invalid local credential check.');
  // A rolling window keeps the scan linear in the submitted text. Confirm candidates with SHA-256.
  let factor = 1;
  for (let i = 1; i < saved.length; i++) factor = Math.imul(factor, 31);
  return (value) =>
    containsDecodedText(value, (text) => {
      let hash = 0;
      for (let i = 0; i < text.length; i++) {
        if (i >= saved.length) hash -= Math.imul(text.charCodeAt(i - saved.length), factor);
        hash = advance(hash, text.charCodeAt(i));
        if (
          i + 1 >= saved.length &&
          hash === saved.rolling &&
          digest(text.slice(i + 1 - saved.length, i + 1)) === saved.digest
        )
          return true;
      }
      return false;
    });
}
