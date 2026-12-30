// 0.1.35: a person's own OpenAlex key stays on the machine and goes to OpenAlex alone.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { processContext } from '../src/context.ts';
import { LaunchAccounts } from '../src/launch/accounts.ts';
import { LOCAL_DEVELOPMENT } from '../src/profile.ts';
import {
  LookupUnavailable,
  lookupHeaders,
  openAlexReader,
  politeReader,
  type LookupOptions,
  type LookupReader,
} from '../src/launch/novelty-http.ts';

const key = 'synthetic-openalex-key';

test('the key is a file of its own, readable by its owner only, and a private text wherever it comes from', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ch-openalex-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'launch-accounts.json');
  const accounts = new LaunchAccounts(file);
  assert.equal(await accounts.openAlexKey(), null);
  assert.deepEqual(await accounts.retainedSecrets(), []);
  await accounts.saveOpenAlexKey(key);
  const saved = path.join(directory, 'launch-openalex.json');
  assert.equal((await fs.stat(saved)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(directory), ['launch-openalex.json']);
  assert.deepEqual(await new LaunchAccounts(file).openAlexKey(), { key, from: 'saved' });
  assert.ok((await accounts.retainedSecrets()).includes(key));
  // The environment's key is used first, and both are kept out of public files.
  const both = new LaunchAccounts(file, { openAlexKey: ' from-environment ' });
  assert.deepEqual(await both.openAlexKey(), { key: 'from-environment', from: 'environment' });
  assert.deepEqual((await both.retainedSecrets()).toSorted(), ['from-environment', key].toSorted());
  for (const value of ['', 'two words'])
    assert.deepEqual(await new LaunchAccounts(file, { openAlexKey: value }).openAlexKey(), {
      key,
      from: 'saved',
    });
  await assert.rejects(accounts.saveOpenAlexKey('two words'));
  await accounts.saveOpenAlexKey(null);
  assert.equal(await accounts.openAlexKey(), null);
});

test('only OpenAlex over HTTPS is sent the key, never a redirect elsewhere, and never in the address', () => {
  const bearer = { host: 'api.openalex.org', key };
  const sent = (address: string) =>
    (lookupHeaders(new URL(address), 'application/json', bearer) as { authorization?: string }).authorization;
  assert.equal(sent('https://api.openalex.org/works?search=x'), 'Bearer ' + key);
  for (const address of [
    'http://api.openalex.org/works',
    'https://api.openalex.org:8443/works',
    'https://openalex.org/works',
    'https://api.openalex.org.example.org/works',
    'https://api.semanticscholar.org/graph',
  ])
    assert.equal(sent(address), undefined, address);
  assert.ok(!('authorization' in lookupHeaders(new URL('https://api.openalex.org/works'), 'application/json')));
});

test('a refused key is said once and left out, so OpenAlex is still searched', async () => {
  const seen: [string, string | undefined][] = [];
  const read: LookupReader = async (url, options) => {
    seen.push([url.href, options.bearer?.key]);
    if (options.bearer) throw new LookupUnavailable('Access was refused (HTTP 401).', 401);
    return { status: 200, url, headers: {}, body: Buffer.from('{}') };
  };
  const options: LookupOptions = { maxBytes: 10, accept: 'application/json', signal: new AbortController().signal };
  let refusals = 0;
  const reader = openAlexReader(read, key, () => refusals++);
  const work = new URL('https://api.openalex.org/works');
  await reader(new URL('https://oeis.org/search'), options);
  await reader(work, options);
  await reader(work, options);
  assert.equal(refusals, 1);
  assert.deepEqual(seen, [
    ['https://oeis.org/search', undefined],
    [work.href, key],
    [work.href, undefined],
    [work.href, undefined],
  ]);
  // Any other failure is the service's own, and the key stays in use.
  const busy = openAlexReader(
    async (_url, { bearer }) => {
      assert.equal(bearer?.key, key);
      throw new LookupUnavailable('HTTP 429.', 429);
    },
    key,
    () => assert.fail()
  );
  for (let n = 0; n < 2; n++) await assert.rejects(busy(work, options), { status: 429 });
  assert.equal(refusals, 1);
});

test('a refused key does not count as a pause, only OpenAlex’s own refusal drops it, and a reply that repeats it is not kept', async () => {
  const options: LookupOptions = { maxBytes: 99, accept: 'application/json', signal: new AbortController().signal };
  const work = new URL('https://api.openalex.org/works');
  const reply = (url: URL, body = '{}') => ({ status: 200, url, headers: {}, body: Buffer.from(body) });
  for (const status of [401, 403]) {
    let refusals = 0;
    // As installed: the program's own reader already keeps each host's pauses.
    const inner = politeReader(async (url, { bearer }) => {
      if (bearer) throw new LookupUnavailable('Access was refused.', status, '30', 'api.openalex.org');
      return reply(url);
    });
    assert.equal((await openAlexReader(inner, key, () => refusals++)(work, options)).status, 200);
    assert.equal(refusals, 1);
  }
  const elsewhere = openAlexReader(
    async () => {
      throw new LookupUnavailable('Access was refused (HTTP 401).', 401, null, 'other.example.org');
    },
    key,
    () => assert.fail('the key was not refused')
  );
  await assert.rejects(elsewhere(work, options), { status: 401 });
  const repeats = openAlexReader(
    async (url) => reply(url, `{"id":"${key}"}`),
    key,
    () => assert.fail()
  );
  await assert.rejects(repeats(work, options), (error: Error) => !error.message.includes(key));
});

test('OPENALEX_API_KEY leaves the environment before any program is started', async (t) => {
  const before = process.env.OPENALEX_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.OPENALEX_API_KEY;
    else process.env.OPENALEX_API_KEY = before;
  });
  process.env.OPENALEX_API_KEY = key;
  const context = await processContext(LOCAL_DEVELOPMENT, { probeCommandName: false });
  assert.equal(context.openAlexKey, key);
  assert.ok(!('OPENALEX_API_KEY' in context.env) && !('OPENALEX_API_KEY' in process.env));
});
