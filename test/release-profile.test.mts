// A release build: one public https origin compiled in at build time, no LOCAL DEVELOPMENT labels, its origin
// printed where a development build prints the local endpoint, and its own state beside the development build's.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { releaseProfileSource } from '../scripts/build.mts';
import {
  LOCAL_DEVELOPMENT,
  RELEASE_ORIGIN,
  profileTitle,
  releaseProfile,
  releaseStateFolder,
  validProfile,
} from '../src/profile.ts';
import { launchJournalRoot } from '../src/launch/journal.ts';
import { launchAccountFile } from '../src/launch/accounts.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

test('a release origin is a bare https origin, refused otherwise', () => {
  const profile = releaseProfile('https://coldharvest.example');
  assert.deepEqual(profile, { kind: 'release', label: null, backendOrigin: 'https://coldharvest.example' });
  assert.equal(releaseProfile('https://coldharvest.example/').backendOrigin, 'https://coldharvest.example');
  assert.ok(validProfile(profile) && validProfile(LOCAL_DEVELOPMENT));
  assert.equal(profileTitle(profile), 'ColdHarvest');
  assert.equal(profileTitle(LOCAL_DEVELOPMENT), 'ColdHarvest — LOCAL DEVELOPMENT');
  for (const origin of [
    'http://coldharvest.example',
    'ftp://coldharvest.example',
    'https://user:secret@coldharvest.example',
    'https://coldharvest.example/v2',
    'https://coldharvest.example?x=1',
    'https://coldharvest.example#top',
    'https://COLDHARVEST.example',
    'coldharvest.example',
    '',
  ])
    assert.throws(() => releaseProfile(origin), Error, origin);
});

test('a release build keeps its own state beside the development build’s', () => {
  const env = { XDG_STATE_HOME: '/s', XDG_CONFIG_HOME: '/c' };
  const release = releaseProfile('https://coldharvest.example');
  assert.equal(launchJournalRoot(env), '/s/coldharvest/local-development/launch-journals');
  assert.equal(
    launchJournalRoot(env, release),
    path.join('/s/coldharvest', releaseStateFolder(release), 'launch-journals')
  );
  assert.equal(launchAccountFile(env), '/c/coldharvest/local-development/launch-accounts.json');
  assert.equal(
    launchAccountFile(env, release),
    path.join('/c/coldharvest', releaseStateFolder(release), 'launch-accounts.json')
  );
  // Each origin has its own: a receipt one service issued is never sent to another.
  assert.match(releaseStateFolder(release), /^release-coldharvest\.example-[0-9a-f]{12}$/);
  // Origins that read alike still get folders of their own.
  const folders = ['https://service:8443', 'https://service_8443', 'https://service', 'https://service:443'].map(
    (origin) => releaseStateFolder(releaseProfile(origin.replace(':443', '')))
  );
  assert.equal(new Set(folders.slice(0, 3)).size, 3);
  assert.equal(folders[2], folders[3], 'the default port is the same origin');
});

test('the built release CLI names its https origin and carries no development label', async (t) => {
  const compiled = path.join(root, 'dist', 'profile.js');
  assert.ok(fs.existsSync(compiled), 'build first (pnpm build)');
  assert.match(fs.readFileSync(compiled, 'utf8'), /export const BUILD_PROFILE = LOCAL_DEVELOPMENT;/);
  assert.throws(() => releaseProfileSource(fs.readFileSync(compiled, 'utf8'), 'http://127.0.0.1:3030'), /https/);
  assert.equal(RELEASE_ORIGIN, 'https://coldharvest.io');
  assert.match(
    releaseProfileSource(fs.readFileSync(compiled, 'utf8'), RELEASE_ORIGIN),
    /export const BUILD_PROFILE = releaseProfile\("https:\/\/coldharvest\.io"\);/
  );
  // A port nothing listens on: the CLI is refused at once, without any network beyond loopback.
  const port = await new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = server.address() as net.AddressInfo;
      server.close(() => resolve(free));
    });
  });
  const origin = `https://127.0.0.1:${port}`;
  // A copy outside the checkout; its imports resolve through a link to the checkout's node_modules.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-release-build-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(path.join(root, 'dist'), path.join(copy, 'dist'), { recursive: true });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(copy, 'package.json'));
  const profile = path.join(copy, 'dist', 'profile.js');
  fs.writeFileSync(profile, releaseProfileSource(fs.readFileSync(profile, 'utf8'), origin));
  const { BUILD_PROFILE, RELEASE_TERMS_VERSION, termsVersion } = await import(pathToFileURL(profile).href);
  assert.deepEqual(BUILD_PROFILE, { kind: 'release', label: null, backendOrigin: origin });
  // C5: the release build's first-run notice accepts the release Terms version (the server's publishedTerms).
  assert.equal(termsVersion(BUILD_PROFILE), RELEASE_TERMS_VERSION);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-release-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    NO_COLOR: '1',
    TERM: 'dumb',
  };
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(copy, 'dist', 'cli.js'), ...args], { encoding: 'utf8', env, cwd: home });
  const help = cli('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^ColdHarvest\n/);
  assert.match(help.stdout, new RegExp(`Service: ${origin.replace(/\./g, '\\.')}$`, 'm'));
  assert.doesNotMatch(help.stdout, /LOCAL DEVELOPMENT|local-development|127\.0\.0\.1:3030/);
  // The admin-only helpers command is not listed, in the help or the welcome; it still runs for an admin.
  const welcome = cli();
  assert.equal(welcome.status, 0, welcome.stderr);
  for (const text of [help.stdout, welcome.stdout]) assert.doesNotMatch(text, /helpers/);
  assert.match(welcome.stdout, /run CH-N/);
  assert.match(welcome.stdout, /start as a guest.*public/);
  assert.match(welcome.stdout, / go` to begin/);
  assert.doesNotMatch(welcome.stdout, / login` to begin/);
  const login = cli('login');
  const output = login.stdout + login.stderr;
  assert.doesNotMatch(output, /LOCAL DEVELOPMENT|local backend|127\.0\.0\.1:3030/);
  assert.match(output, /Could not connect to ColdHarvest\./);
  assert.match(output, new RegExp(`Endpoint: ${origin.replace(/\./g, '\\.')}`));
  assert.ok(!fs.existsSync(path.join(home, 'state', 'coldharvest', 'local-development')));
});
