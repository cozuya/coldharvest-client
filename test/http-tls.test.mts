// A release build reaches its origin over https with the platform's certificate checks left on: an untrusted
// certificate is refused before any request is sent. Offline: a local server with a throwaway self-signed key.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  automaticRetryWords,
  createNodeHttpClient,
  securityFailure,
  TransportError,
  type HttpClient,
} from '../src/http.ts';
import tls from 'node:tls';
import { verificationHttpClient } from '../src/launch/verification-http.ts';

const openssl = spawnSync('openssl', ['version']).status === 0;

test('an https origin is reached with certificate verification on; an untrusted certificate is refused', {
  skip: !openssl && 'openssl is not available to make a throwaway certificate',
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem'),
    cert = path.join(dir, 'cert.pem');
  const made = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1'].concat([
      '-subj',
      '/CN=127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ]),
    { encoding: 'utf8' }
  );
  assert.equal(made.status, 0, made.stderr);
  let requests = 0;
  const server = https.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    (_request, response) => {
      requests++;
      response.end('{}');
    }
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const client = createNodeHttpClient({ timeoutMs: 5000, maxBodyBytes: 1024 });
  // An inherited setting that would switch Node's default verification off changes nothing.
  const inherited = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  t.after(() => {
    if (inherited === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = inherited;
  });
  await assert.rejects(
    client.request(
      new URL(`https://127.0.0.1:${port}/v2/session`),
      { method: 'GET', body: null, headers: { accept: 'application/json' } },
      new AbortController().signal
    ),
    (error: unknown) =>
      error instanceof TransportError &&
      error.failure === 'network' &&
      /SELF_SIGNED|UNABLE_TO_VERIFY|CERT/.test(error.code ?? '') &&
      securityFailure(error)
  );
  assert.equal(requests, 0, 'nothing reached the server over an untrusted connection');
  // Other schemes are never sent.
  await assert.rejects(
    client.request(
      new URL('ftp://127.0.0.1/'),
      { method: 'GET', body: null, headers: {} },
      new AbortController().signal
    ),
    (error: unknown) => error instanceof TransportError && error.code === 'UNSUPPORTED_PROTOCOL'
  );
});

test('c#160: verification sends again after a lost connection, never after a refused certificate', async () => {
  const sent: string[] = [];
  const failing = (code: string, after = Infinity): HttpClient => ({
    async request() {
      sent.push(code);
      if (sent.length > after) return { status: 200, headers: {}, body: Buffer.from('{}') } as never;
      throw new TransportError('network', code);
    },
  });
  const message = { method: 'GET', body: null, headers: {} } as const;
  const url = new URL('https://research.example/v2/session');
  for (const code of [
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'INVALID_PURPOSE',
    'PATH_LENGTH_EXCEEDED',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED',
    'ERR_SSL_DH_KEY_TOO_SMALL',
    // #156: the service's fixed handshake refusals.
    'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
    'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
    'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE',
  ]) {
    sent.length = 0;
    const started = Date.now();
    await assert.rejects(
      verificationHttpClient(failing(code), 60_000).request(url, message, new AbortController().signal),
      (error: unknown) => error instanceof TransportError && error.code === code
    );
    assert.deepEqual([sent.length, Date.now() - started < 5_000], [1, true], code);
  }
  // A name that did not resolve for a moment, or a TLS connection that broke off, is sent again.
  for (const code of [
    'EAI_AGAIN',
    'ERR_SSL_UNEXPECTED_EOF_WHILE_READING',
    'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR',
    'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC',
  ]) {
    sent.length = 0;
    const reply = await verificationHttpClient(failing(code, 1), 60_000).request(
      url,
      message,
      new AbortController().signal
    );
    assert.deepEqual([reply.status, sent.length], [200, 2], code);
  }
  // #156 H8a: a failure at the end of the window says how many times the request was sent again.
  sent.length = 0;
  const lost = await verificationHttpClient(failing('ECONNRESET'), 700)
    .request(url, message, new AbortController().signal)
    .catch((error: unknown) => error);
  assert.ok(lost instanceof TransportError);
  assert.equal(lost.resends, sent.length - 1);
  assert.ok(lost.resends >= 1);
  assert.match(automaticRetryWords(lost), /^The request was sent again (once|\d+ times); no further automatic retry/);
  // One send that is refused at once was never sent again.
  sent.length = 0;
  const refused = await verificationHttpClient(failing('CERT_HAS_EXPIRED'), 700)
    .request(url, message, new AbortController().signal)
    .catch((error: unknown) => error);
  assert.ok(refused instanceof TransportError);
  assert.equal(automaticRetryWords(refused), 'No automatic retry was made.');
});

test("#156: the pinned runtime's own handshake-failure alert is a security failure, not retried", {
  skip: !openssl && 'openssl is not available to make a throwaway certificate',
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem'),
    cert = path.join(dir, 'cert.pem');
  const made = spawnSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
    '-keyout',
    key,
    '-out',
    cert,
  ]);
  assert.equal(made.status, 0);
  // A service that shares no cipher with the client refuses the handshake with a handshake-failure alert.
  const server = tls.createServer({
    key: fs.readFileSync(key),
    cert: fs.readFileSync(cert),
    maxVersion: 'TLSv1.2',
    ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256',
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const code = await new Promise<string>((resolve) => {
    const socket = tls.connect({
      host: '127.0.0.1',
      port: (server.address() as { port: number }).port,
      rejectUnauthorized: false,
      maxVersion: 'TLSv1.2',
      ciphers: 'ECDHE-ECDSA-CHACHA20-POLY1305',
    });
    socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? ''));
    socket.on('secureConnect', () => resolve('connected'));
  });
  assert.match(code, /^ERR_SSL_.*ALERT_HANDSHAKE_FAILURE$/);
  assert.equal(securityFailure(new TransportError('network', code)), true, code);
});
