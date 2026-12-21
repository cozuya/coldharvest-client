// `pnpm pack:release [https origin]`: the release build packed as the public `coldharvest` npm package, without
// publishing it. It builds the release (`RELEASE_ORIGIN` unless another origin is given), stages exactly the runtime
// files with a release manifest and the npm README, audits them and packs the tarball into release-pack/. Only the
// staged copy of dist/profile.js is bound to the release origin: the checkout's dist/ stays the development build
// throughout, even if packing is interrupted. Nothing is published; `pnpm build` and `pnpm pack:local` are unaffected.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, releaseProfileSource, ROOT } from './build.mts';
import { publicationApacheLicense } from '../src/launch/publish/apache-license.ts';
import { npmEnvironment, packageProblems, runNpm, withPackageStage } from './package-contents.mts';
import { sha256File } from './pack-local.mts';
import { DEVELOPMENT_TERMS_VERSION, RELEASE_ORIGIN, RELEASE_TERMS_VERSION, releaseProfile } from '../src/profile.ts';

export const RELEASE_VERSION = '0.1.24';
export const RELEASE_LICENSE = 'Apache-2.0';
/** The public source repository: the release manifest's `repository` and `bugs` derive from it (docs/release.md). */
export const RELEASE_REPOSITORY_URL = 'https://github.com/cozuya/coldharvest-client';

/** C5: why the release Terms version cannot be packed, or null when it is a published one. */
export function releaseTermsProblem(terms: string | undefined): string | null {
  if (terms === undefined) return 'missing';
  if (terms === DEVELOPMENT_TERMS_VERSION)
    return "still the development placeholder: set RELEASE_TERMS_VERSION in src/profile.ts to the server's publishedTerms (cozuya/coldharvest#150)";
  return /^\d{4}-\d{2}-\d{2}$/.test(terms) ? null : `not a published version (${terms})`;
}
export const RELEASE_DESTINATION = path.join(ROOT, 'release-pack');

type Manifest = Record<string, unknown> & { scripts?: Record<string, string> };

/**
 * The published manifest: the development one without its publication guard, development tooling and scripts
 * (only the best-effort `ch` shortcut postinstall remains), at the release version, under the owner's chosen license,
 * Apache-2.0: the checkout's LICENSE, with its NOTICE for the bundled contract artifact and Zod.
 */
/**
 * #156 Q2-2: the npm README names the service a release talks to. It is written for coldharvest.io; a release packed
 * for another origin names that origin instead, so its readers are not sent to a service it never uses.
 */
export function releaseReadme(text: string, origin: string = RELEASE_ORIGIN): string {
  if (origin === RELEASE_ORIGIN) return text;
  const { host } = new URL(origin);
  // One pass, so a written origin is never rewritten again (`staging.coldharvest.io` holds the release host).
  return text.replace(/https:\/\/coldharvest\.io|coldharvest\.io/g, (found) =>
    found.startsWith('https:') ? origin : host
  );
}
export function releaseManifest(
  development: Manifest,
  version: string = RELEASE_VERSION,
  origin: string = RELEASE_ORIGIN
): Manifest {
  const { private: _private, devDependencies: _dev, packageManager: _pm, scripts, ...kept } = development;
  return {
    ...kept,
    version,
    license: RELEASE_LICENSE,
    description: 'Put your own AI subscriptions to work on open mathematics problems.',
    homepage: origin,
    // The public source and issue tracker, shown on the npm page (and what npm provenance would bind to).
    repository: { type: 'git', url: 'git+' + RELEASE_REPOSITORY_URL + '.git' },
    bugs: { url: RELEASE_REPOSITORY_URL + '/issues' },
    keywords: ['mathematics', 'open problems', 'research', 'cli', 'claude', 'codex'],
    scripts: { postinstall: String(scripts?.postinstall) },
  };
}

const SECRETS: readonly [string, RegExp][] = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // The token signatures the publication privacy screen uses (src/launch/publish/privacy.ts).
  [
    'access token',
    /\b(?:gh[pousr]_|github_pat_|sk-|glpat-|xox[abposr]-)[A-Za-z0-9_-]{16}|\bnpm_[A-Za-z0-9]{36}|\bAIza[A-Za-z0-9_-]{35}|\b(?:AKIA|ASIA)[A-Z0-9]{16}/,
  ],

  // A literal user and password (a `${…}` placeholder or the words `user`/`username`:`pass`/`password` is not one).
  ['Mongo credentials', /mongodb(?:\+srv)?:\/\/(?!(?:user(?:name)?):(?:pass(?:word)?)@)[^\s"'`/:@$]+:[^\s"'`@$]+@/],
];

/** The compiled release Terms version: a literal, or the development placeholder's name it is held at. */
function releaseTermsIn(profile: string): string | undefined {
  const literal = /export const RELEASE_TERMS_VERSION(?:: string)? = ['"]([^'"]*)['"]/.exec(profile)?.[1];
  if (literal !== undefined) return literal;
  return /export const RELEASE_TERMS_VERSION(?:: string)? = DEVELOPMENT_TERMS_VERSION;/.test(profile)
    ? DEVELOPMENT_TERMS_VERSION
    : undefined;
}

const SIGNED_TOKEN = /\beyJ[A-Za-z0-9_-]{8,512}\.eyJ[A-Za-z0-9_-]{8}/;

/** What would be wrong with publishing the staged package: allowlist, manifest, profile, README and secrets. */
export function releaseProblems(stage: string, files: readonly string[], origin: string): string[] {
  const problems = packageProblems(files);
  // #156 (Q2): the legacy loopback login is development-only; no installed command loads it.
  for (const file of files) if (file.startsWith('dist/development/')) problems.push(`development module: ${file}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(stage, 'package.json'), 'utf8')) as Manifest;
  if (manifest.private !== undefined) problems.push('manifest: still private');
  if (manifest.version !== RELEASE_VERSION) problems.push(`manifest: version ${String(manifest.version)}`);
  if (manifest.devDependencies !== undefined) problems.push('manifest: devDependencies');
  const scripts = Object.keys(manifest.scripts ?? {});
  if (scripts.some((name) => name !== 'postinstall')) problems.push(`manifest: scripts ${scripts.join(', ')}`);
  const profile = fs.readFileSync(path.join(stage, 'dist', 'profile.js'), 'utf8');
  if (!profile.includes(`export const BUILD_PROFILE = releaseProfile(${JSON.stringify(origin)});`))
    problems.push('dist/profile.js: not bound to the release origin');
  // C5: a hosted service issues guests only for its published Terms version, never the development placeholder.
  const terms = releaseTermsIn(profile);
  const termsProblem = releaseTermsProblem(terms);
  if (termsProblem) problems.push(`dist/profile.js: the release Terms version is ${termsProblem}`);
  if (manifest.license !== RELEASE_LICENSE) problems.push(`manifest: license ${String(manifest.license)}`);
  if (fs.readFileSync(path.join(stage, 'LICENSE'), 'utf8') !== publicationApacheLicense)
    problems.push('LICENSE: not the Apache License 2.0');
  // The owner's licence of the bundled contract artifact, which carries none of its own (2026-12-13).
  const notice = path.join(stage, 'NOTICE');
  if (!fs.existsSync(notice) || fs.readFileSync(notice, 'utf8') !== fs.readFileSync(path.join(ROOT, 'NOTICE'), 'utf8'))
    problems.push('NOTICE: not the package NOTICE');
  const readme = fs.readFileSync(path.join(stage, 'README.md'), 'utf8');
  if (!readme.includes('npx coldharvest go') || /LOCAL DEVELOPMENT|pnpm install/.test(readme))
    problems.push('README.md: not the npm README');
  else if (releaseReadme(fs.readFileSync(path.join(ROOT, 'npm', 'README.md'), 'utf8'), origin) !== readme)
    problems.push('README.md: not the npm README for the release origin');
  for (const file of files) {
    // ColdHarvest's own files; the bundled contract and Zod ship as their authors published them.
    const own = !file.startsWith('node_modules/');
    if (own && (/(?:^|\/)(?:tests?|fixtures?|__tests__)\//.test(file) || /\.(?:test|spec)\.[cm]?[jt]s$/.test(file)))
      problems.push(`test or fixture file: ${file}`);
    const text = fs.readFileSync(path.join(stage, file));
    if (text.includes(0)) continue;
    const body = text.toString('utf8');
    for (const [what, pattern] of SECRETS) if (pattern.test(body)) problems.push(`${what}: ${file}`);
    // Signed tokens only in ColdHarvest's own files: Zod's shipped tests carry example JWTs.
    if (own && SIGNED_TOKEN.test(body)) problems.push(`signed token: ${file}`);
  }
  return problems;
}

export function packRelease(
  origin: string = RELEASE_ORIGIN,
  destination: string = RELEASE_DESTINATION,
  terms: string = RELEASE_TERMS_VERSION
) {
  const { backendOrigin } = releaseProfile(origin);
  // C5: refused before anything is built: a hosted service would refuse every new guest of this release.
  const termsProblem = releaseTermsProblem(terms);
  if (termsProblem) throw new Error(`The release cannot be packed: its Terms version is ${termsProblem}.`);
  const target = path.resolve(destination);
  build(ROOT);
  return withPackageStage(ROOT, (stage) => {
    const profile = path.join(stage, 'dist', 'profile.js');
    fs.writeFileSync(profile, releaseProfileSource(fs.readFileSync(profile, 'utf8'), backendOrigin));
    // #156 (Q2): the legacy loopback login (go-v1's DevelopmentService) stays out of the release.
    fs.rmSync(path.join(stage, 'dist', 'development'), { recursive: true, force: true });
    const development = JSON.parse(fs.readFileSync(path.join(stage, 'package.json'), 'utf8')) as Manifest;
    fs.writeFileSync(
      path.join(stage, 'package.json'),
      JSON.stringify(releaseManifest(development, RELEASE_VERSION, backendOrigin), null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(stage, 'README.md'),
      releaseReadme(fs.readFileSync(path.join(ROOT, 'npm', 'README.md'), 'utf8'), backendOrigin)
    );
    const env = npmEnvironment();
    const listed = runNpm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: stage, env });
    const dry = JSON.parse(listed)[0];
    const files: string[] = dry.files.map(({ path: file }: { path: string }) => file);
    const problems = releaseProblems(stage, files, backendOrigin);
    if (problems.length) throw new Error(`The release package failed its audit:\n${problems.join('\n')}`);
    // Packed into a fresh directory, so an earlier tarball can never be reported as this one, then checked against
    // the integrity of the pack that was audited before it replaces any earlier tarball.
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    const fresh = fs.mkdtempSync(path.join(target, '.pack-'));
    try {
      const packed = JSON.parse(
        runNpm(['pack', '--json', '--ignore-scripts', '--dry-run=false', '--pack-destination', fresh], {
          cwd: stage,
          env,
        })
      )[0];
      const written = path.join(fresh, packed.filename);
      if (!fs.existsSync(written) || packed.integrity !== dry.integrity)
        throw new Error('npm did not write the audited release package.');
      const tarball = path.join(target, packed.filename);
      fs.renameSync(written, tarball);
      return { tarball, sha256: sha256File(tarball), files: files.length, origin: backendOrigin };
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const packed = packRelease(process.argv[2] ?? RELEASE_ORIGIN);
    console.log(`Packed the ColdHarvest release ${RELEASE_VERSION} for ${packed.origin}.`);
    console.log(`Artifact: ${packed.tarball}`);
    console.log(`SHA-256:  ${packed.sha256}`);
    console.log(`Terms:    ${RELEASE_TERMS_VERSION} (must equal the hosted service's CH_TERMS_VERSION).`);
    console.log(`Files:    ${packed.files} (allowlist, manifest, profile, Terms, README and secret audit passed).`);
    console.log(`License:  ${RELEASE_LICENSE}. Nothing was published.`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
