// GO-BOOTSTRAP against deterministic local HTTP fixtures (issue #2 B04), in process through the
// transport and signal seams. Every fixture records the method, path, headers, body, and count.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { requestBootstrap, classifyReply } from '../src/bootstrap.ts';
import { presentConnectionCheck } from '../src/presenter.ts';
import { textCells } from '../src/text.ts';
import type { CliContext } from '../src/context.ts';
import { createNodeTransport } from '../src/http.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bootstrap-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const ESC = String.fromCharCode(0x1b);

interface Recorded {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

type Handler = (request: http.IncomingMessage, response: http.ServerResponse, recorded: Recorded) => void;

async function fixture(handler: Handler) {
  const requests: Recorded[] = [];
  const sockets = new Set<import('node:net').Socket>();
  let closedConnections = 0;
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      const recorded = { method: request.method, url: request.url, headers: request.headers, body };
      requests.push(recorded);
      handler(request, response, recorded);
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      closedConnections++;
      sockets.delete(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    closedConnections: () => closedConnections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function json(response: http.ServerResponse, status: number, value: unknown, headers: http.OutgoingHttpHeaders = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(value));
}

function capture() {
  let text = '';
  return { stream: { write: (chunk: string) => ((text += chunk), true), isTTY: false }, text: () => text };
}

async function go(origin: string, args: string[] = ['go'], options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
  const stdout = capture();
  const stderr = capture();
  const context: CliContext = {
    invocationCwd: tmp,
    commandName: 'coldharvest',
    version: '0.0.0-dev.0',
    profile: { kind: 'development', label: 'LOCAL DEVELOPMENT', backendOrigin: origin },
    env: {},
    stdout: stdout.stream,
    stderr: stderr.stream,
  };
  const transport = createNodeTransport({ timeoutMs: options.timeoutMs ?? 2000, maxBodyBytes: 64 * 1024 });
  // Legacy protocol regression: exercise its transport/presenter directly, not the new authenticated CLI.
  const code = await presentConnectionCheck(context, args[1] ? path.resolve(tmp, args[1]) : null, () =>
    requestBootstrap(transport, origin, options.signal ?? new AbortController().signal)
  );
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

function assertNoPong(output: string) {
  assert.equal(output.includes('Backend replied: pong'), false, 'a failure must never look like success');
  assert.equal(output.includes(ESC), false, 'no terminal controls from the backend reach the screen');
}

test('a validated pong succeeds after exactly one POST of {} with JSON headers', async (t) => {
  const server = await fixture((_request, response) => json(response, 200, { kind: 'pong' }));
  t.after(server.close);
  const result = await go(server.origin);
  assert.equal(result.code, 0, result.stdout);
  assert.equal(
    result.stdout,
    [
      'ColdHarvest — LOCAL DEVELOPMENT',
      `Connecting to the local backend at ${server.origin}…`,
      'Backend replied: pong',
      'Connection check finished. No research was started.',
      '',
    ].join('\n')
  );
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request?.method, 'POST');
  assert.equal(request?.url, '/v1/target-requests');
  assert.equal(request?.headers['content-type'], 'application/json');
  assert.equal(request?.headers.accept, 'application/json');
  assert.equal(request?.body, '{}');
  assert.equal(request?.headers.authorization, undefined, 'no credentials are sent');
  assert.equal(request?.headers.cookie, undefined);
});

test('a supplied results path is shown but never sent', async (t) => {
  const server = await fixture((_request, response) => json(response, 200, { kind: 'pong' }));
  t.after(server.close);
  const result = await go(server.origin, ['go', './results/secret-name example']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Results path: ".*results\/secret-name example"/);
  assert.equal(server.requests[0]?.body, '{}');
  assert.equal(JSON.stringify(server.requests[0]).includes('secret-name'), false, 'no path in body, URL, or headers');
  assert.equal(fs.existsSync(path.join(tmp, 'results')), false, 'nothing created');
});

test('a backend that is not running is explained without a fake pong', async () => {
  const server = await fixture(() => undefined);
  const origin = server.origin;
  await server.close(); // nothing listens on this port any more
  const result = await go(origin);
  assert.equal(result.code, 4);
  assert.match(result.stdout, /Could not connect to the local backend\.\nEndpoint: http:\/\/127\.0\.0\.1:\d+\n/);
  assert.match(result.stdout, /cozuya\/coldharvest checkout .*`pnpm start`/);
  assertNoPong(result.stdout);
});

test('no answer, or a reply that stalls mid-body, times out without retrying', async (t) => {
  const silent = await fixture(() => undefined);
  t.after(silent.close);
  const started = Date.now();
  const result = await go(silent.origin, ['go'], { timeoutMs: 300 });
  assert.equal(result.code, 4);
  assert(Date.now() - started < 2000, 'bounded by the transport deadline');
  assert.match(result.stdout, /did not answer in time\.\nThe check did not finish and was not retried\./);
  assert.equal(silent.requests.length, 1);
  assertNoPong(result.stdout);

  const stalled = await fixture((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"kind":');
  });
  t.after(stalled.close);
  const slowBody = await go(stalled.origin, ['go'], { timeoutMs: 300 });
  assert.equal(slowBody.code, 4, 'the deadline covers receiving the body');
  assert.match(slowBody.stdout, /did not answer in time/);
});

test('a connection dropped mid-reply is reported as unfinished', async (t) => {
  const server = await fixture((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
    response.write('{"kind":"po');
    setTimeout(() => response.socket?.destroy(), 20);
  });
  t.after(server.close);
  const result = await go(server.origin);
  assert.equal(result.code, 4);
  assert.match(result.stdout, /connection closed before the reply finished/);
  assertNoPong(result.stdout);
});

test('HTTP errors are explained by status, with a sanitized request ID', async (t) => {
  const cases: Array<[number, unknown, http.OutgoingHttpHeaders, RegExp]> = [
    [
      503,
      { error: { code: 'MONGO_UNAVAILABLE', message: 'Local MongoDB is unavailable.' }, requestId: 'req-42' },
      {},
      /The backend is up, but its MongoDB is not ready\.\n.*\nRequest ID: req-42\n/,
    ],
    [503, { error: { code: 'OTHER', message: 'x' } }, {}, /answered with HTTP 503\.\nError code: OTHER\n/],
    [404, { message: 'Not Found' }, {}, /no bootstrap route \(HTTP 404\)\.\nPOST \/v1\/target-requests is missing/],
    [401, {}, {}, /refused the request \(HTTP 401\)\.\nThis build sends no credentials/],
    [403, {}, { 'x-request-id': 'hdr-7' }, /refused the request \(HTTP 403\)[\s\S]*Request ID: hdr-7\n/],
    [
      500,
      { error: { code: 'INTERNAL', message: `${ESC}[31mboom` }, requestId: `${ESC}]0;x` },
      {},
      /HTTP 500\.\nError code: INTERNAL\n/,
    ],
  ];
  for (const [status, body, headers, expected] of cases) {
    const server = await fixture((_request, response) => json(response, status, body, headers));
    t.after(server.close);
    const result = await go(server.origin);
    assert.equal(result.code, 4, `${status}`);
    assert.match(result.stdout, expected);
    assert.equal(result.stdout.includes(`Request ID: ${ESC}`), false);
    assert.equal(result.stdout.includes('boom'), false, 'backend free text is not echoed');
    assertNoPong(result.stdout);
    assert.equal(server.requests.length, 1, 'never retried');
  }
});

test('anything but the exact JSON pong is a protocol mismatch', async (t) => {
  const cases: Array<[http.OutgoingHttpHeaders, string, RegExp]> = [
    [{ 'content-type': 'text/html' }, '<html><body>{"kind":"pong"}</body></html>', /It was not JSON\./],
    [{ 'content-type': 'application/json' }, '{"kind":"pong"', /Its JSON could not be read\./],
    [{ 'content-type': 'application/json' }, '{"kind":"pong","extra":true}', /did not match \{"kind":"pong"\}/],
    [{ 'content-type': 'application/json' }, '{"kind":"Pong"}', /did not match/],
    [
      { 'content-type': 'application/json' },
      '{"kind":"existing_target","targetId":"CH-1"}',
      /research target or scout task/,
    ],
    [{ 'content-type': 'application/json' }, '{"kind":"scout_task"}', /research target or scout task/],
    [{}, '{"kind":"pong"}', /It was not JSON\./],
  ];
  for (const [headers, body, expected] of cases) {
    const server = await fixture((_request, response) => {
      response.writeHead(200, headers);
      response.end(body);
    });
    t.after(server.close);
    const result = await go(server.origin);
    assert.equal(result.code, 4, body);
    assert.match(result.stdout, /The backend reply was not the expected pong\./);
    assert.match(result.stdout, expected);
    assert.equal(result.stdout.includes('<html>'), false, 'raw HTML is never dumped');
    assertNoPong(result.stdout);
  }
});

test('redirects are refused and never followed', async (t) => {
  const target = await fixture((_request, response) => json(response, 200, { kind: 'pong' }));
  t.after(target.close);
  const server = await fixture((_request, response) => {
    response.writeHead(302, { location: `${target.origin}/v1/target-requests` });
    response.end();
  });
  t.after(server.close);
  const result = await go(server.origin);
  assert.equal(result.code, 4);
  assert.match(result.stdout, /tried to redirect \(HTTP 302\)\.\nRedirects are not followed\./);
  assert.equal(target.requests.length, 0, 'the redirect target is never contacted');
  assertNoPong(result.stdout);
});

test('an oversized reply is cut off at 64 KiB', async (t) => {
  for (const declared of [true, false]) {
    const server = await fixture((_request, response) => {
      const big = `{"kind":"pong","pad":"${'x'.repeat(70 * 1024)}"}`;
      response.writeHead(200, {
        'content-type': 'application/json',
        ...(declared ? { 'content-length': Buffer.byteLength(big) } : {}),
      });
      response.end(big);
    });
    t.after(server.close);
    const result = await go(server.origin);
    assert.equal(result.code, 4);
    assert.match(result.stdout, /larger than 64 KiB\.\nIt was not read further\./);
    assert(result.stdout.length < 1000, 'bounded diagnostic');
    assertNoPong(result.stdout);
  }
});

test('an interrupt aborts the outstanding request, exits 130, and sends nothing more', async (t) => {
  const server = await fixture(() => undefined);
  t.after(server.close);
  const interrupt = new AbortController();
  const pending = go(server.origin, ['go'], { timeoutMs: 5000, signal: interrupt.signal });
  while (server.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  const started = Date.now();
  interrupt.abort();
  const result = await pending;
  assert(Date.now() - started < 1000, 'aborts promptly');
  assert.equal(result.code, 130);
  assert.match(
    result.stdout,
    /Connection check cancelled\.\nNo further requests were made\.\nNo research was started\./
  );
  assertNoPong(result.stdout);
  while (server.closedConnections() === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(server.requests.length, 1);
});

test('reply classification needs status 200, JSON, and the exact schema', () => {
  const reply = (status: number, mediaType: string | null, body: string, requestIdHeader: string | null = null) => ({
    status,
    mediaType,
    requestIdHeader,
    body: new TextEncoder().encode(body),
  });
  assert.deepEqual(classifyReply(reply(200, 'application/json', '{"kind":"pong"}')), { kind: 'pong' });
  assert.deepEqual(classifyReply(reply(201, 'application/json', '{"kind":"pong"}')), {
    kind: 'unexpected_status',
    status: 201,
    code: null,
    requestId: null,
  });
  assert.deepEqual(classifyReply(reply(503, 'application/json', '{}', 'bad id with spaces')), {
    kind: 'unexpected_status',
    status: 503,
    code: null,
    requestId: null,
  });
  const invalidUtf8 = { ...reply(200, 'application/json', ''), body: new Uint8Array([0x7b, 0xff, 0x7d]) };
  assert.deepEqual(classifyReply(invalidUtf8), { kind: 'protocol_mismatch', reason: 'invalid_json' });
});

test('a non-HTTP answer on the port is a protocol mismatch, not an unreachable backend', async (t) => {
  const listener = net.createServer((socket) => {
    socket.on('data', () => socket.end('garbage that is not HTTP at all\r\n\r\n'));
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));
  const result = await go(`http://127.0.0.1:${(listener.address() as AddressInfo).port}`);
  assert.equal(result.code, 4);
  assert.match(
    result.stdout,
    /The backend reply was not the expected pong\.\nIt was not an HTTP reply; [^\n]* may be in use by another program\./
  );
  assert.equal(result.stdout.includes('HPE_'), false);
  assertNoPong(result.stdout);
});

test('an interrupt before the request starts opens no connection at all', async (t) => {
  let connections = 0;
  const server = await fixture((_request, response) => json(response, 200, { kind: 'pong' }));
  t.after(server.close);
  const counter = net.connect(Number(new URL(server.origin).port), '127.0.0.1');
  await new Promise((resolve) => counter.on('connect', resolve));
  counter.destroy(); // establish the baseline: one probe connection
  await new Promise((resolve) => setTimeout(resolve, 50));
  connections = server.closedConnections();
  const interrupt = new AbortController();
  interrupt.abort();
  const result = await go(server.origin, ['go'], { signal: interrupt.signal });
  assert.equal(result.code, 130);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(server.closedConnections(), connections, 'no new connection');
  assert.equal(server.requests.length, 0);
});

test('HTTP framing that breaks after the headers is not mistaken for another program', async (t) => {
  const listener = net.createServer((socket) => {
    socket.on('data', () =>
      socket.end(
        'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\nZZ\r\n{}\r\n0\r\n\r\n'
      )
    );
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));
  const result = await go(`http://127.0.0.1:${(listener.address() as AddressInfo).port}`);
  assert.equal(result.code, 4);
  assert.match(result.stdout, /Its body was not valid HTTP after the reply started\./);
  assert.equal(result.stdout.includes('another program'), false);
  assertNoPong(result.stdout);
});

test('result lines follow a terminal resized while the request was outstanding', async () => {
  let text = '';
  const terminal = { write: (chunk: string) => ((text += chunk), true), isTTY: true, columns: 80 };
  const context: CliContext = {
    invocationCwd: tmp,
    commandName: 'coldharvest',
    version: '0.0.0-dev.0',
    profile: { kind: 'development', label: 'LOCAL DEVELOPMENT', backendOrigin: 'http://127.0.0.1:3030' },
    env: { TERM: 'xterm-256color' },
    stdout: terminal,
    stderr: terminal,
  };
  const code = await presentConnectionCheck(context, null, async () => {
    terminal.columns = 40; // the user narrows the window during the request
    return { kind: 'not_found', requestId: 'req-1' };
  });
  assert.equal(code, 4);
  const visible = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.split('\r').at(-1) ?? '').replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g'), ''));
  const after = visible.slice(visible.findIndex((line) => line.includes('no bootstrap route')));
  for (const line of after) assert(textCells(line) <= 40, `${JSON.stringify(line)} is wider than 40 columns`);
  assert(after.some((line) => line.includes('Request ID: req-1')));
});
