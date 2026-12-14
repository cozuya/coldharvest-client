// Build profile compiled into this package. The default build is the expressly authorized, unpublished LOCAL
// DEVELOPMENT client from issue #2: it talks only to the fixed local backend and `private: true` blocks registry
// publication. A release build (`pnpm build:release [https://…]`, by default `RELEASE_ORIGIN`) compiles one public https origin into
// `BUILD_PROFILE` instead. There is deliberately no command-line option or environment variable that selects
// another origin at run time.

import { createHash } from 'node:crypto';

export interface BuildProfile {
  // `development`: the local backend, with its development login. `release`: a hosted service behind its website.
  readonly kind: 'development' | 'release';
  // Shown on every screen of a development build so it is never mistaken for a release client; null in a release.
  readonly label: string | null;
  // The only service origin this build contacts.
  readonly backendOrigin: string;
}

/** The production website and service: a release build's origin unless the build names another. */
export const RELEASE_ORIGIN = 'https://coldharvest.io';

export const LOCAL_DEVELOPMENT: BuildProfile = Object.freeze({
  kind: 'development',
  label: 'LOCAL DEVELOPMENT',
  backendOrigin: 'http://127.0.0.1:3030',
});

/**
 * The release profile for a public origin given at build time: `https:` only, a bare origin (no credentials, path,
 * query or fragment). Anything else is refused, so a release build can never talk to a plain-http or local backend
 * by mistake.
 */
export function releaseProfile(origin: string): BuildProfile {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error(`The release origin is not a URL: ${JSON.stringify(origin)}.`);
  }
  if (url.protocol !== 'https:') throw new Error('The release origin must use https.');
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== ''))
    throw new Error('The release origin must be a bare https origin (no credentials, path, query or fragment).');
  if (origin.replace(/\/$/, '') !== url.origin)
    throw new Error(`The release origin must be written as its canonical form: ${url.origin}.`);
  return Object.freeze({ kind: 'release', label: null, backendOrigin: url.origin });
}

/**
 * C5: the Terms of Use version a new guest accepts at the first-run notice (go-v2.25 `acceptedTermsVersion`). A hosted
 * service issues a guest only for its own published version (the server's `publishedTerms` in
 * `packages/accounts/src/terms.ts`, which its `CH_TERMS_VERSION` must equal), so a release build sends that version.
 * Both move together when the Terms change. The local development server runs with the placeholder.
 *
 * The release value is the server's `publishedTerms.version`: the #150 Terms text landed as 2026-12-04 (server
 * 2975f0d) and was revised as 2026-12-12, 2026-12-13 and 2026-12-14 (§2: a guest signs in before `novelty`, `verify`
 * or `publish`, as this client already requires). `pnpm pack:release` refuses the placeholder.
 */
export const DEVELOPMENT_TERMS_VERSION = 'placeholder-localhost';
export const RELEASE_TERMS_VERSION: string = '2026-12-14';

/** The Terms version this build's first-run notice accepts. */
export const termsVersion = (profile: Pick<BuildProfile, 'kind'>): string =>
  profile.kind === 'release' ? RELEASE_TERMS_VERSION : DEVELOPMENT_TERMS_VERSION;

/** Whether `profile` is exactly one this package can build: the fixed development profile, or a valid release. */
export function validProfile(profile: BuildProfile): boolean {
  if (profile.kind === 'development')
    return profile.label === LOCAL_DEVELOPMENT.label && profile.backendOrigin === LOCAL_DEVELOPMENT.backendOrigin;
  try {
    return profile.label === null && releaseProfile(profile.backendOrigin).backendOrigin === profile.backendOrigin;
  } catch {
    return false;
  }
}

/**
 * The folder a release build keeps its state in, under `coldharvest/`: one per origin, so a receipt or journal one
 * service issued is never sent to another. The host is there for people; the digest of the whole canonical origin
 * keeps any two origins apart (`release-<host>-<12 hex>`).
 */
export function releaseStateFolder(profile: Pick<BuildProfile, 'backendOrigin'>): string {
  const url = new URL(profile.backendOrigin);
  const digest = createHash('sha256').update(url.origin).digest('hex').slice(0, 12);
  return `release-${url.hostname.replace(/[^a-z0-9.-]/g, '_')}-${digest}`;
}

/** The screen title: the product name, with the development label in a development build. */
export const profileTitle = (profile: BuildProfile) =>
  profile.label === null ? 'ColdHarvest' : `ColdHarvest — ${profile.label}`;

// The profile of this build. A release build replaces this one line of `dist/profile.js` (scripts/build.mts).
export const BUILD_PROFILE: BuildProfile = LOCAL_DEVELOPMENT;
