import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import dns from 'node:dns';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { packageVersion } from '../src/context.ts';
import { gzipSync } from 'node:zlib';

test('replays lookup transport with DNS, redirects and compressed responses', async (t) => {
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const requests = [];
  const optionsSeen = [];
  const pending = new Map();
  t.mock.method(dns, 'lookup', (name, _options, callback) => {
    assert.equal(name, 'proof.example.org');
    callback(null, [
      { address: '127.0.0.1', family: 4 },
      { address: '1.1.1.1', family: 4 },
      { address: '2606:4700::1111', family: 6 },
      { address: '::ffff:169.254.169.254', family: 6 },
    ]);
  });
  t.mock.method(https, 'request', (url, options, callback) => {
    requests.push(url.href);
    optionsSeen.push(options);
    const request = new EventEmitter();
    request.end = () => {
      queueMicrotask(() => {
        const next = pending.get(url.pathname);
        assert(next, url.href);
        const response = Readable.from([next.body ?? Buffer.alloc(0)]);
        response.statusCode = next.status;
        response.headers = next.headers ?? {};
        callback(response);
      });
    };
    return request;
  });
  syncBuiltinESMExports();
  const { readPublicLookup } = await import('../src/launch/novelty-http.ts');
  const options = { signal: new AbortController().signal, maxBytes: 60, accept: 'text/plain' };
  pending.set('/zero', {
    status: 404,
    body: Buffer.from('{"result":null}'),
    headers: { 'content-type': 'application/json' },
  });
  const zero = await readPublicLookup(new URL('https://proof.example.org/zero'), { ...options, acceptStatus: [404] });
  assert.equal(zero.status, 404);
  assert.equal(zero.body.toString(), '{"result":null}');
  assert.equal(
    optionsSeen[0].headers['user-agent'],
    `ColdHarvest/${packageVersion()} (research client; +https://coldharvest.io)`
  );
  optionsSeen[0].lookup('proof.example.org', { all: true }, (error, records) => {
    assert.ifError(error);
    assert.deepEqual(records, [
      { address: '1.1.1.1', family: 4 },
      { address: '2606:4700::1111', family: 6 },
    ]);
  });
  pending.set('/private', { status: 302, headers: { location: 'https://127.0.0.1/untouched' } });
  await assert.rejects(readPublicLookup(new URL('https://proof.example.org/private'), options), /public HTTPS/);
  assert(!requests.some((url) => url.includes('127.0.0.1')));
  pending.set('/blocked', { status: 302, headers: { location: 'https://blocked.example.org/untouched' } });
  await assert.rejects(
    readPublicLookup(new URL('https://proof.example.org/blocked'), {
      ...options,
      beforeRequest: (url) => {
        if (url.hostname === 'blocked.example.org') throw new Error('guarded');
      },
    })
  );
  assert(!requests.some((url) => url.includes('blocked.example.org')));
  // The one site no lookup asks, as given and as a redirect.
  pending.set('/never', { status: 302, headers: { location: 'https://www.worldresearchstate.com/p/1' } });
  for (const url of ['https://worldresearchstate.com/p/1', 'https://proof.example.org/never'])
    await assert.rejects(readPublicLookup(new URL(url), options), /does not read this site/);
  assert(!requests.some((url) => url.includes('worldresearchstate')));
  pending.set('/gzip', { status: 200, body: gzipSync(Buffer.alloc(1000)), headers: { 'content-encoding': 'gzip' } });
  await assert.rejects(readPublicLookup(new URL('https://proof.example.org/gzip'), options), /could not be read/);
});
