// A release build reaches its origin over https with the platform's certificate checks left on: an untrusted
// certificate is refused before any request is sent. Offline: a local server with a throwaway self-signed key.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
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

test('#192: the environment’s proxy carries service requests; https is tunnelled with its certificate still checked', {
  skip: !openssl && 'openssl is not available to make a throwaway certificate',
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem'),
    cert = path.join(dir, 'cert.pem');
  const made = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1'].concat([
      '-subj',
      '/CN=service.example',
      '-keyout',
      key,
      '-out',
      cert,
    ]),
    { encoding: 'utf8' }
  );
  assert.equal(made.status, 0, made.stderr);
  let origin = 0;
  const secure = https.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    (_request, response) => {
      origin++;
      response.end('{}');
    }
  );
  const plain = http.createServer((_request, response) => {
    origin++;
    response.end('{"direct":true}');
  });
  // The proxy answers plain requests itself and tunnels CONNECT to the local https origin, whatever name it asks for:
  // nothing here resolves a name.
  const seen: string[] = [];
  const proxy = http.createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    response.setHeader('content-type', 'application/json');
    response.end('{"proxied":true}');
  });
  proxy.on('connect', (request: http.IncomingMessage, socket: net.Socket) => {
    seen.push(`CONNECT ${request.url}`);
    const upstream = net.connect((secure.address() as AddressInfo).port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  for (const server of [secure, plain, proxy]) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
  }
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const client = createNodeHttpClient(
    { timeoutMs: 5000, maxBodyBytes: 1024 },
    { HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl }
  );
  const get = (url: string) =>
    client.request(
      new URL(url),
      { method: 'GET', body: null, headers: { accept: 'application/json' } },
      new AbortController().signal
    );
  const reply = await get('http://service.example/v2/session');
  assert.deepEqual([reply.status, Buffer.from(reply.body).toString()], [200, '{"proxied":true}']);
  assert.deepEqual(seen, ['GET http://service.example/v2/session']);
  // The https request goes through the tunnel, and the origin's untrusted certificate is still refused there.
  await assert.rejects(get('https://service.example/v2/session'), (error: unknown) => {
    return error instanceof TransportError && securityFailure(error);
  });
  assert.deepEqual(seen.at(-1), 'CONNECT service.example:443');
  assert.equal(origin, 0, 'nothing reached the origin over an untrusted connection');
  // A loopback origin (the local development backend) is reached directly.
  const local = await get(`http://127.0.0.1:${(plain.address() as AddressInfo).port}/v2/session`);
  assert.deepEqual([Buffer.from(local.body).toString(), origin, seen.length], ['{"direct":true}', 1, 2]);
});

test('#192: a proxy setting Node refuses fails the request as a code, never showing the setting or its password', async () => {
  const uncaught: unknown[] = [];
  const record = (error: unknown) => void uncaught.push(error);
  process.on('uncaughtException', record);
  try {
    for (const proxy of ['http://user:secret@[bad', 'http://user:secret@proxy.example:99999']) {
      const client = createNodeHttpClient({ timeoutMs: 100, maxBodyBytes: 1024 }, { HTTPS_PROXY: proxy });
      await assert.rejects(
        client.request(
          new URL('https://service.example/v2/session'),
          { method: 'GET', body: null, headers: {} },
          new AbortController().signal
        ),
        (error: unknown) =>
          error instanceof TransportError &&
          error.failure === 'network' &&
          error.code === 'ERR_PROXY_INVALID_CONFIG' &&
          !error.message.includes('secret')
      );
    }
    // Past the deadline nothing is left armed.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', record);
  }
});

test('#192: a proxy that never answers CONNECT is let go at the deadline and on cancellation, its connection closed', async () => {
  // The proxy accepts each connection and says nothing. Each one must close once the request has failed, or the
  // stalled tunnel keeps the command alive.
  const closed: Promise<void>[] = [];
  const accepted: net.Socket[] = [];
  const proxy = net.createServer((socket) => {
    accepted.push(socket);
    socket.on('error', () => {});
    // It reads (and ignores) the CONNECT, so it sees the client close the connection.
    socket.resume();
    closed.push(new Promise((resolve) => socket.once('close', () => resolve())));
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const client = createNodeHttpClient({ timeoutMs: 300, maxBodyBytes: 1024 }, { HTTPS_PROXY: proxyUrl });
    const get = (signal: AbortSignal) =>
      client.request(new URL('https://service.example/v2/session'), { method: 'GET', body: null, headers: {} }, signal);
    const released = async (count: number) => {
      assert.equal(closed.length, count);
      const bound = new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), 2000).unref());
      assert.equal(await Promise.race([closed.at(-1)!.then(() => 'closed' as const), bound]), 'closed');
    };
    await assert.rejects(get(new AbortController().signal), (error: unknown) => {
      return error instanceof TransportError && error.failure === 'timeout';
    });
    await released(1);
    const cancel = new AbortController();
    const cancelled = get(cancel.signal);
    while (closed.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    cancel.abort();
    await assert.rejects(cancelled, (error: unknown) => error instanceof TransportError && error.failure === 'aborted');
    await released(2);
  } finally {
    // A connection the client left open would hold the server: close the proxy's side so a failure is reported.
    for (const socket of accepted) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  }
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
