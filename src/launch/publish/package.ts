import { readVerificationRestatement } from '../verification-checker.ts';
import { expandedStatementFile } from '../verification-statement-text.ts';
import { publicationApacheLicense } from './apache-license.ts';
import { readFile } from 'node:fs/promises';
import { withCheckedStatement } from './readme.ts';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { safeRelativePathSchema, transportPathKey } from '@coldharvest/contracts/go-v2';
import {
  publicationCitationKey,
  publicationTitle,
  validatePublicationDocumentLinks,
  publicationRunUrl,
  type PublicationProof,
} from './readme.ts';

import {
  publicationManifest,
  publicationReplayPath,
  publicationReplayScript,
  publicationInstallScript,
  publicationFetchScript,
  publicationTreeDigest,
  publicationInventoryCheck,
  publicationReproductionGuide,
} from './reproduction.ts';

import { proofCertificatePath, publicationExportRoots } from './proof-export.ts';

export const publicationDocuments = [
  'README.md',
  'PROOF.md',
  'PROVENANCE.md',
  'PRIOR_ART.md',
  'VERIFICATION_REPORT.md',
  'REPRODUCE.md',
  'CITATION.cff',
  'LICENSE',
  'verify.sh',
  'scripts/install-lean.sh',
  'scripts/fetch-deps.sh',
  'scripts/audit.py',
  'scripts/check-package.py',
] as const;

export type PublicationDocument = (typeof publicationDocuments)[number] | 'NOTICE';

export interface PublicationSourceFile {
  path: string;
  sha256: string;
  byteLength: number;
  open(signal?: AbortSignal): AsyncIterable<Uint8Array>;
}

export interface PublicationPackageInput {
  documents: Readonly<Partial<Record<PublicationDocument, string>>>;
  /** The adapter supplies only explicitly selected public files for the exact run. */
  /** The adapter projects the passed check's files, including its evidence/ subtree. */
  checked: readonly PublicationSourceFile[];
  proof: PublicationProof;
  noveltyDate: string;
  /** Client-owned navigation for the selected result. Never an author-supplied citation. */
  runNumber?: number;
  /** Public search record for this result. It is not an author-written file or a Lean input. */
  searchEvidence?: string;
  citationUrls?: readonly string[];
  embedsThirdPartyMaterial: boolean;
}

export interface PublicationPackageFile {
  path: string;
  executable: boolean;
  sha256: string;
  byteLength: number;
}

interface PlannedPackageFile {
  path: string;
  executable: boolean;
  source: Pick<PublicationSourceFile, 'open'>;
  expectedSha256?: string;
  expectedLength?: number;
}

export interface PublicationPackage {
  title: string;
  root: string;
  files: readonly PublicationPackageFile[];
}

export const publicationSourceManifest = 'SOURCE_SHA256SUMS';
export const publicationSearchRecord = 'evidence/novelty.txt';
const requiredChecked = [
  'Verification.lean',
  'lean-toolchain',
  'lake-manifest.json',
  'TOOLCHAIN.json',
  'evidence/build.log',
  'evidence/kernel-check.log',
  'evidence/verification.json',
];
const execFiles = new Set([
  'verify.sh',
  'scripts/install-lean.sh',
  'scripts/fetch-deps.sh',
  'scripts/audit.py',
  'scripts/check-package.py',
]);
const setupHelpers: Partial<Record<PublicationDocument, string>> = {
  LICENSE: publicationApacheLicense,
  'verify.sh': `#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
exec ./scripts/replay-lean.sh "$@"
`,
  'scripts/audit.py': `#!/usr/bin/env python3
import os
import sys
from pathlib import Path

replay = Path(__file__).resolve().with_name("replay-lean.sh")
os.execv(replay, [str(replay), *sys.argv[1:]])
`,
  'scripts/install-lean.sh': publicationInstallScript,
  'scripts/check-package.py': publicationInventoryCheck,
  'REPRODUCE.md': publicationReproductionGuide,
  'scripts/fetch-deps.sh': publicationFetchScript,
};
const allowedProse = new Set<string>(
  publicationDocuments.filter((name) => !name.startsWith('scripts/') && name !== 'verify.sh')
);
allowedProse.add('NOTICE');
const checkedReserved = new Set(
  [
    '.github',
    '.gitattributes',
    'scripts',
    'original',
    ...publicationDocuments,
    'NOTICE',
    publicationSourceManifest,
    publicationManifest,
  ].map(transportPathKey)
);

function assertPortablePath(path: string): void {
  if (path === '.gitattributes') return;
  if (
    !safeRelativePathSchema.safeParse(path).success ||
    path
      .split('/')
      .some(
        (component) =>
          component === '' ||
          component === '.' ||
          component === '..' ||
          /[\\<>:"|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[. ]$/u.test(component) ||
          /^(?:\.git|git~[0-9]+|\.gitmodules|\.gitattributes|\.lake)$/i.test(component)
      )
  )
    throw new Error('Publication input contains an unsafe file path.');
}

function comparePaths(left: { path: string }, right: { path: string }): number {
  return Buffer.compare(Buffer.from(left.path), Buffer.from(right.path));
}

export function assertPublicationPaths(files: readonly { path: string }[]): void {
  const paths = new Map<string, string>();
  const fileNames = new Set<string>();
  for (const { path } of files) {
    assertPortablePath(path);
    const components = path.split('/');
    for (let depth = 1; depth <= components.length; depth += 1) {
      const prefix = components.slice(0, depth).join('/');
      const key = transportPathKey(prefix);
      const existing = paths.get(key);
      const isFile = depth === components.length;
      if ((existing && existing !== prefix) || fileNames.has(key) || (isFile && paths.has(key))) {
        throw new Error('Publication input contains conflicting file paths.');
      }
      paths.set(key, prefix);
      if (isFile) fileNames.add(key);
    }
  }
}

function textFile(path: string, text: string, executable = false): PlannedPackageFile {
  return {
    path,
    executable,
    source: {
      async *open() {
        yield Buffer.from(text);
      },
    },
  };
}

function planPublicationSources({ checked }: Pick<PublicationPackageInput, 'checked'>): PlannedPackageFile[] {
  const verified = checked.map((source) => {
    const root = transportPathKey(source.path.split('/')[0] ?? '');
    if (checkedReserved.has(root))
      throw new Error('Checked files must retain their paths outside reserved namespaces.');
    return {
      path: source.path,
      source,
      expectedSha256: source.sha256,
      expectedLength: source.byteLength,
      executable: false,
    };
  });
  const present = new Set(verified.map((file) => file.path));
  if (
    requiredChecked.some((path) => !present.has(path)) ||
    !(present.has('lakefile.toml') || present.has('lakefile.lean'))
  ) {
    throw new Error('The passed check must supply the Lake project, toolchain pins and verification evidence.');
  }
  if (verified.some(({ expectedSha256 }) => !/^[a-f0-9]{64}$/.test(expectedSha256))) {
    throw new Error('Every checked source must carry its recorded SHA-256.');
  }
  if (verified.some(({ expectedLength }) => !Number.isSafeInteger(expectedLength) || expectedLength < 0)) {
    throw new Error('Every checked source must carry its recorded byte length.');
  }
  return verified;
}

function publicationSourcePlan(input: Pick<PublicationPackageInput, 'checked'>): PlannedPackageFile[] {
  const sources = planPublicationSources(input);
  assertPublicationPaths([
    ...sources,
    { path: publicationSourceManifest },
    { path: proofCertificatePath },
    { path: publicationSearchRecord },
  ]);
  return sources.sort(comparePaths);
}

export function validatePublicationSources(input: Pick<PublicationPackageInput, 'checked'>): void {
  publicationSourcePlan(input);
}

export function publicationDocumentContents(documents: PublicationPackageInput['documents'], requiresNotice = false) {
  const authoredPaths: PublicationDocument[] = [...publicationDocuments];
  if (requiresNotice || documents.NOTICE !== undefined) authoredPaths.push('NOTICE');
  return authoredPaths.map((path) => {
    const text = setupHelpers[path] ?? documents[path];
    if (typeof text !== 'string' || !text.trim()) throw new Error(`Model output must supply ${path}.`);
    return { path, text };
  });
}

function planDocuments(
  input: Omit<PublicationPackageInput, 'checked'>,
  sources: readonly { path: string }[],
  authoredReadme?: string,
  authoredPriorArt?: string
): { title: string; authored: PlannedPackageFile[] } {
  const { documents } = input;
  const allowedDocuments = new Set<string>([...publicationDocuments, 'NOTICE']);
  if (Object.keys(documents).some((path) => !allowedDocuments.has(path))) {
    throw new Error('Model output contains an unexpected publication document.');
  }

  const readme =
    authoredReadme === undefined
      ? withCheckedStatement(documents['README.md'] ?? '', input.proof)
      : (documents['README.md'] ?? '');
  const contents = publicationDocumentContents(
    { ...documents, 'README.md': readme },
    input.embedsThirdPartyMaterial
  ).map((document) =>
    document.path === 'REPRODUCE.md' && input.proof.verifiedPlatform === 'macOS arm64'
      ? {
          ...document,
          text: document.text.replace(
            '# Reproduce the checked proof\n',
            '# Linux reproduction\n\nThe [verification report](VERIFICATION_REPORT.md) records the passing Mac check. Use this guide to independently test reproduction on Linux x86-64.\n'
          ),
        }
      : document
  );
  const authored = contents.map(({ path, text }) => textFile(path, text, execFiles.has(path)));

  const attributes = textFile('.gitattributes', '* -text -ident !filter !working-tree-encoding\n');
  const generated = [
    attributes,
    textFile(expandedStatementFile, input.proof.statement),
    ...(input.searchEvidence ? [textFile(publicationSearchRecord, input.searchEvidence)] : []),
    textFile('scripts/export-root.lean', publicationExportRoots),
    textFile('scripts/tree-digest.py', publicationTreeDigest),
    textFile(publicationReplayPath, publicationReplayScript, true),
    ...authored,
  ].sort(comparePaths);
  const inventory = [
    ...generated,
    ...sources,
    { path: proofCertificatePath },
    { path: publicationSourceManifest },
    { path: publicationManifest },
  ];
  assertPublicationPaths(inventory);
  const paths = new Set(inventory.map((file) => file.path));
  const citations = input.citationUrls && new Set(input.citationUrls.map(publicationCitationKey));
  // A client-owned search record must not hide an unrecorded link in the supplied manuscript.
  if (authoredPriorArt) validatePublicationDocumentLinks(authoredPriorArt, paths, 'PRIOR_ART.md', citations);
  for (const { path, text } of contents) {
    if (path.endsWith('.md') && path !== 'README.md') validatePublicationDocumentLinks(text, paths, path, citations);
  }
  // Only the rendered README gets the canonical link for this run.
  const run = publicationRunUrl(input.runNumber);
  if (run) citations?.add(publicationCitationKey(run));
  const title = publicationTitle(readme, input.proof, input.noveltyDate, paths, citations, authoredReadme);
  return { title, authored: generated };
}

async function stageFile(
  root: string,
  file: PlannedPackageFile,
  signal?: AbortSignal
): Promise<PublicationPackageFile> {
  signal?.throwIfAborted();
  const components = file.path.split('/');
  const dir = join(root, ...components.slice(0, -1));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const digest = createHash('sha256');
  let byteLength = 0;
  async function* snapshot(): AsyncGenerator<Buffer> {
    for await (const chunk of file.source.open(signal)) {
      signal?.throwIfAborted();
      // A reader can reuse its own buffers. The digest and writer consume this same copy.
      byteLength += chunk.byteLength;
      if (file.expectedLength !== undefined && byteLength > file.expectedLength) {
        throw new Error(`Publication source exceeds its recorded byte length: ${file.path}.`);
      }
      const bytes = Buffer.from(chunk);
      digest.update(bytes);
      yield bytes;
    }
  }
  await writeFile(join(root, ...components), snapshot(), {
    flag: 'wx',
    mode: file.executable ? 0o700 : 0o600,
    signal,
  });
  signal?.throwIfAborted();
  if (file.expectedLength !== undefined && byteLength !== file.expectedLength) {
    throw new Error(`Publication source does not match its recorded byte length: ${file.path}.`);
  }
  const sha256 = digest.digest('hex');
  if (file.expectedSha256 !== undefined && sha256 !== file.expectedSha256) {
    throw new Error(`Publication source does not match its recorded SHA-256: ${file.path}.`);
  }
  return { path: file.path, executable: file.executable, sha256, byteLength };
}

function manifestLines(files: readonly PublicationPackageFile[]): string {
  return files.map(({ path, sha256 }) => `${sha256}  ${path === '-' ? './-' : path}\n`).join('');
}

/** Add only trusted, fixed-format digests after replay. All authored bytes were already scanned. */
export async function certifyPublication(
  root: string,
  files: PublicationPackageFile[],
  fingerprint: string,
  signal?: AbortSignal
) {
  const receipt = files.find((item) => item.path === 'evidence/verification.json');
  const index = files.findIndex((item) => item.path === publicationManifest);
  if (!receipt || index < 0 || !/^[a-f0-9]{64}$/u.test(fingerprint))
    throw new Error('Incomplete proof export evidence.');
  const certificate =
    JSON.stringify({
      format: 'coldharvest-proof-export-v1',
      receiptSha256: receipt.sha256,
      exportSha256: fingerprint,
    }) + '\n';
  const proof = await stageFile(root, textFile(proofCertificatePath, certificate), signal);
  files.splice(index, 1);
  files.push(proof);
  // The approved directory is private, owned by this validation and discarded in full on error.
  await rm(join(root, publicationManifest));
  const manifest = await stageFile(
    root,
    textFile(publicationManifest, manifestLines(files.sort(comparePaths))),
    signal
  );
  files.push(manifest);
  files.sort(comparePaths);
  return [proof, manifest];
}

export type PublicationSourceSnapshot = Pick<PublicationPackage, 'root' | 'files'>;

/** Captures the recorded sources before authoring. The caller owns the private directory. */
export async function stagePublicationSources(
  parent: string,
  input: Pick<PublicationPackageInput, 'checked'>,
  signal?: AbortSignal
): Promise<PublicationSourceSnapshot> {
  signal?.throwIfAborted();
  const sources = publicationSourcePlan(input);
  const root = await mkdtemp(join(parent, 'publication-'));
  try {
    const files = [];
    for (const file of sources) files.push(await stageFile(root, file, signal));
    return { root, files };
  } catch (error) {
    await rm(root, { force: true, recursive: true });
    throw error;
  }
}

// Plan the fixed documents against the actual package inventory before paid editorial review.
export function validatePublicationDraft(
  snapshot: PublicationSourceSnapshot,
  input: Omit<PublicationPackageInput, 'checked'>,
  authoredReadme: string,
  authoredPriorArt: string | undefined
): void {
  planDocuments(input, snapshot.files, authoredReadme, authoredPriorArt);
}

export async function assemblePublicationPackage(
  snapshot: PublicationSourceSnapshot,
  input: Omit<PublicationPackageInput, 'checked'>,
  signal?: AbortSignal,
  authoredReadme?: string
): Promise<PublicationPackage> {
  signal?.throwIfAborted();
  const { root } = snapshot;
  const files = [...snapshot.files];
  if (authoredReadme !== undefined && input.proof.restatementDeclaration !== undefined) {
    if (input.proof.restatementSignature !== undefined) {
      const receipt = readVerificationRestatement(await readFile(join(root, 'evidence/build.log')));
      if (
        !receipt ||
        receipt.declaration !== input.proof.restatementDeclaration ||
        receipt.signature !== input.proof.restatementSignature ||
        receipt.signature !== input.proof.readableStatement
      )
        throw new Error('The readable Lean statement differs from the passing restatement receipt.');
    } else if (
      input.proof.readableStatement !==
      new TextDecoder('utf-8', { fatal: true }).decode(await readFile(join(root, 'Verification.lean')))
    )
      throw new Error('The readable Lean statement differs from the checked Verification.lean source.');
  }
  const { title, authored } = planDocuments(input, files, authoredReadme);
  for (const file of authored) files.push(await stageFile(root, file, signal));
  files.sort(comparePaths);
  // The templates verify source and scripts independently of editable prose and generated evidence.
  const sources = files.filter(({ path }) => !path.startsWith('evidence/') && !allowedProse.has(path));
  files.push(await stageFile(root, textFile(publicationSourceManifest, manifestLines(sources)), signal));
  files.push(await stageFile(root, textFile(publicationManifest, manifestLines(files.sort(comparePaths))), signal));
  return { title, root, files: files.sort(comparePaths) };
}

/** Stages a complete package. The caller owns the returned private directory and its cleanup. */
export async function stagePublicationPackage(
  parent: string,
  input: PublicationPackageInput,
  signal?: AbortSignal
): Promise<PublicationPackage> {
  const snapshot = await stagePublicationSources(parent, input, signal);
  try {
    return await assemblePublicationPackage(snapshot, input, signal);
  } catch (error) {
    await rm(snapshot.root, { force: true, recursive: true });
    throw error;
  }
}
