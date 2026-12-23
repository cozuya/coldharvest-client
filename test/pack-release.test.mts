// The public npm package: the release manifest and the audit `pnpm pack:release` runs before packing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  packRelease,
  RELEASE_LICENSE,
  releaseManifest,
  releaseProblems,
  releaseReadme,
  releaseTermsProblem,
  RELEASE_VERSION,
} from '../scripts/pack-release.mts';
import {
  DEVELOPMENT_TERMS_VERSION,
  LOCAL_DEVELOPMENT,
  RELEASE_TERMS_VERSION,
  releaseProfile,
  termsVersion,
} from '../src/profile.ts';
import { publicationApacheLicense } from '../src/launch/publish/apache-license.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const development = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('the release manifest is the public coldharvest 0.1.28 without development tooling', () => {
  const manifest = releaseManifest(development);
  assert.equal(manifest.name, 'coldharvest');
  assert.equal(manifest.version, RELEASE_VERSION);
  assert.equal(RELEASE_VERSION, '0.1.28');
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.devDependencies, undefined);
  assert.equal(manifest.packageManager, undefined);
  // 0.1.25: no install script, so npm has nothing to warn about; the first command adds `ch`.
  assert.equal(manifest.scripts, undefined);
  assert.deepEqual(manifest.bin, { coldharvest: 'dist/cli.js' });
  // The owner's choice (2026-12-13), for the checkout and the public package alike.
  assert.equal(RELEASE_LICENSE, 'Apache-2.0');
  assert.equal(manifest.license, 'Apache-2.0');
  assert.equal(development.license, 'Apache-2.0');
  assert.equal(fs.readFileSync(path.join(root, 'LICENSE'), 'utf8'), publicationApacheLicense);
  // The bundled contract artifact carries no licence of its own; the NOTICE gives the owner's.
  assert.match(
    fs.readFileSync(path.join(root, 'NOTICE'), 'utf8'),
    /@coldharvest\/contracts[\s\S]*same copyright holder[\s\S]*Apache License, Version 2\.0/
  );
  assert.deepEqual(manifest.dependencies, development.dependencies);
  assert.deepEqual(manifest.bundleDependencies, development.bundleDependencies);
  // R1: the npm page links the public source and issue tracker.
  assert.deepEqual(manifest.repository, {
    type: 'git',
    url: 'git+https://github.com/cozuya/coldharvest-client.git',
  });
  assert.deepEqual(manifest.bugs, { url: 'https://github.com/cozuya/coldharvest-client/issues' });
});

test('#156 Q2-2: a release for another origin names that origin in its README and manifest, never coldharvest.io', () => {
  const readme = fs.readFileSync(path.join(root, 'npm', 'README.md'), 'utf8');
  assert.equal(releaseReadme(readme), readme);
  const other = 'https://research.example.org';
  const rendered = releaseReadme(readme, other);
  assert(!rendered.includes('coldharvest.io'), rendered);
  assert(rendered.includes('research.example.org/terms'));
  assert.equal(releaseManifest(development, RELEASE_VERSION, other).homepage, other);
  // An origin that holds the release host, or a port, is written once.
  for (const origin of ['https://staging.coldharvest.io', 'https://coldharvest.io:8443']) {
    const text = releaseReadme(readme, origin);
    assert(!/staging\.staging|:8443:8443|:8443\.io/.test(text), origin);
    assert(text.includes(`(${origin})`) || text.includes(origin), origin);
    assert(text.includes(`${new URL(origin).host}/terms`), origin);
  }
  assert.equal(releaseManifest(development).homepage, 'https://coldharvest.io');
});

test("C5: a release sends the server's published Terms version; pack:release refuses the placeholder", () => {
  assert.equal(termsVersion(releaseProfile('https://coldharvest.io')), RELEASE_TERMS_VERSION);
  assert.equal(termsVersion(LOCAL_DEVELOPMENT), DEVELOPMENT_TERMS_VERSION);
  assert.equal(DEVELOPMENT_TERMS_VERSION, 'placeholder-localhost');
  // The #150 Terms text landed as the server's publishedTerms 2026-12-04 (server 2975f0d), revised as 2026-12-12, 2026-12-13 and 2026-12-14.
  assert.equal(RELEASE_TERMS_VERSION, '2026-12-14');
  assert.equal(releaseTermsProblem(RELEASE_TERMS_VERSION), null);
  assert.match(releaseTermsProblem(DEVELOPMENT_TERMS_VERSION) ?? '', /development placeholder.*#150/);
  // Refused before any build or staging, so the checkout's dist/ is untouched.
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-release-refused-'));
  try {
    assert.throws(
      () => packRelease('https://coldharvest.io', destination, DEVELOPMENT_TERMS_VERSION),
      /Terms version is still the development placeholder/
    );
    assert.deepEqual(fs.readdirSync(destination), []);
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
  // A server's publishedTerms date is accepted.
  assert.equal(releaseTermsProblem('2026-12-14'), null);
  assert.match(releaseTermsProblem('latest') ?? '', /not a published version/);
});

test('the release audit refuses a development binding, dev scripts, the dev README, fixtures and secrets', (t) => {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-release-audit-'));
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
    fs.writeFileSync(path.join(stage, file), text);
  };
  const origin = 'https://coldharvest.io';
  write('package.json', JSON.stringify(releaseManifest(development)));
  const bound = (terms: string) =>
    `export const RELEASE_TERMS_VERSION = '${terms}';\nexport const BUILD_PROFILE = releaseProfile(${JSON.stringify(origin)});\n`;
  const published = '2026-12-14';
  write('dist/profile.js', bound(published));
  write('README.md', fs.readFileSync(path.join(root, 'npm', 'README.md'), 'utf8'));
  write('LICENSE', fs.readFileSync(path.join(root, 'LICENSE'), 'utf8'));
  write('NOTICE', fs.readFileSync(path.join(root, 'NOTICE'), 'utf8'));
  write('dist/cli.js', '#!/usr/bin/env node\n');
  const files = ['package.json', 'dist/profile.js', 'README.md', 'dist/cli.js'];
  const own = (problems: string[]) => problems.filter((problem) => !/^(?:missing|unexpected) file/.test(problem));
  assert.deepEqual(own(releaseProblems(stage, files, origin)), []);
  // Bound to the development backend, or to another origin.
  write('dist/profile.js', 'export const BUILD_PROFILE = LOCAL_DEVELOPMENT;\n');
  assert.match(own(releaseProblems(stage, files, origin)).join('\n'), /not bound to the release origin/);
  // C5: the development Terms placeholder, which a hosted service refuses for every new guest, written as a literal
  // or as the placeholder's name (how the held value compiles).
  write('dist/profile.js', bound(DEVELOPMENT_TERMS_VERSION));
  assert.match(
    own(releaseProblems(stage, files, origin)).join('\n'),
    /release Terms version is still the development placeholder/
  );
  write(
    'dist/profile.js',
    `export const RELEASE_TERMS_VERSION = DEVELOPMENT_TERMS_VERSION;\nexport const BUILD_PROFILE = releaseProfile(${JSON.stringify(origin)});\n`
  );
  assert.match(
    own(releaseProblems(stage, files, origin)).join('\n'),
    /release Terms version is still the development placeholder/
  );
  write('dist/profile.js', bound(published));
  // #156 (Q2): the legacy loopback login module.
  write('dist/development/service.js', 'export class DevelopmentService {}\n');
  assert.match(
    own(releaseProblems(stage, [...files, 'dist/development/service.js'], origin)).join('\n'),
    /development module: dist\/development\/service\.js/
  );
  // Another license, in the manifest or as the LICENSE text.
  write('package.json', JSON.stringify({ ...releaseManifest(development), license: 'UNLICENSED' }));
  assert.match(own(releaseProblems(stage, files, origin)).join('\n'), /manifest: license UNLICENSED/);
  write('package.json', JSON.stringify(releaseManifest(development)));
  write('LICENSE', 'Copyright (c) 2026. All rights reserved.\n');
  assert.match(own(releaseProblems(stage, files, origin)).join('\n'), /LICENSE: not the Apache License 2\.0/);
  // Only the heading of the license is not the license.
  write('LICENSE', fs.readFileSync(path.join(root, 'LICENSE'), 'utf8').slice(0, 120));
  assert.match(own(releaseProblems(stage, files, origin)).join('\n'), /LICENSE: not the Apache License 2\.0/);
  write('LICENSE', fs.readFileSync(path.join(root, 'LICENSE'), 'utf8'));
  // The NOTICE that licenses the bundled contract artifact, missing or changed.
  fs.rmSync(path.join(stage, 'NOTICE'));
  assert.match(own(releaseProblems(stage, files, origin)).join('\n'), /NOTICE: not the package NOTICE/);
  write('NOTICE', 'ColdHarvest\n');
  assert.match(own(releaseProblems(stage, files, origin)).join('\n'), /NOTICE: not the package NOTICE/);
  write('NOTICE', fs.readFileSync(path.join(root, 'NOTICE'), 'utf8'));
  // Development scripts and the publication guard.
  write(
    'package.json',
    JSON.stringify({ ...releaseManifest(development), private: true, scripts: development.scripts })
  );
  assert.match(own(releaseProblems(stage, files, origin)).join('\n'), /still private[\s\S]*scripts build/);
  write('package.json', JSON.stringify(releaseManifest(development)));
  // The development README.
  write('README.md', fs.readFileSync(path.join(root, 'README.md'), 'utf8'));
  assert.match(own(releaseProblems(stage, files, origin)).join('\n'), /not the npm README/);
  write('README.md', fs.readFileSync(path.join(root, 'npm', 'README.md'), 'utf8'));
  // A fixture of ours, and a credential anywhere (a placeholder is not one).
  write('dist/fixtures/x.js', '');
  // An OpenAI project key with `-` and `_` in its payload, and an npm token.
  write('dist/leak.js', 'const k = "sk-proj-' + 'a-b_'.repeat(10) + '";\n');
  write('dist/npm.js', 'const t = "npm_' + 'A1'.repeat(18) + '";\n');
  write('node_modules/zod/src/tests/x.test.ts', 'const u = "mongodb://username:password@host";\n');
  const problems = own(
    releaseProblems(
      stage,
      [...files, 'dist/fixtures/x.js', 'dist/leak.js', 'dist/npm.js', 'node_modules/zod/src/tests/x.test.ts'],
      origin
    )
  ).join('\n');
  assert.match(problems, /test or fixture file: dist\/fixtures\/x\.js/);
  assert.match(problems, /access token: dist\/leak\.js/);
  assert.match(problems, /access token: dist\/npm\.js/);
  assert.doesNotMatch(problems, /zod/);
});
