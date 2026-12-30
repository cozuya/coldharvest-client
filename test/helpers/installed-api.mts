// Source-only preload. The package still uses its fixed URLs; all sockets/DNS are
// denied except the redirected loopback backend, and provider HTTP is synthetic.
import './network-guard.mjs';
import * as fs from 'node:fs/promises';
import { existsSync, appendFileSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
// Only the historical record fixture shifts time. The isolated Fastify store
// receives the same offset so sessions, leases and the prepublication date agree.
const clockOffset = Number(process.env.CH_TEST_HISTORICAL_CLOCK_OFFSET ?? 0);
if (clockOffset) {
  const date = Date;
  const now = () => date.now() + clockOffset;
  globalThis.Date = new Proxy(date, {
    apply: () => new date(now()).toString(),
    construct: (target, args) => Reflect.construct(target, args.length ? args : [now()]),
    get: (target, property) => (property === 'now' ? now : Reflect.get(target, property)),
  });
}
// The installed process uses the package's own allocator. Only the fixture's
// registry and free-space reading are supplied by this preload.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (specifier !== './scratch-space.js' || !context.parentURL?.endsWith('/dist/providers/subscription.js'))
      return resolved;
    const helper = new URL('./scratch-reservation.mts', import.meta.url).href;
    const source = `import {reserveScratchSpace as actual} from ${JSON.stringify(resolved.url)};
      export {ScratchAdmissionError} from ${JSON.stringify(resolved.url)};
      import {fixtureReservation} from ${JSON.stringify(helper)};
      export const reserveScratchSpace = fixtureReservation(${JSON.stringify(process.env.HOME)},actual,${process.env.CH_TEST_SMALL_SCRATCH === '1' ? 16384 : 'undefined'});`;
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  },
});
// The server checks Host as well as the peer. Keep its real isolated port in the
// test redirect while the installed program still requests the fixed 3030 origin.
const request = http.request;
let interruptedAfterFailure = false;
http.request = ((url: URL, options: http.RequestOptions, callback?: (response: http.IncomingMessage) => void) => {
  assert(url instanceof URL && url.origin === 'http://127.0.0.1:3030');
  const pending = request(url, {
    ...options,
    headers: { ...options.headers, host: `127.0.0.1:${process.env.CH_TEST_BACKEND_PORT}` },
  });
  const emit = pending.emit.bind(pending);
  // #179: what the command's own folder holds when its wrap-up first asks for a helper's inputs (each entry with its
  // file count), so a test can tell whether the run's results folder was written before the helper started.
  const helperInputs = process.env.CH_TEST_HELPER_INPUTS;
  if (helperInputs && options.method === 'POST' && /^\/v2\/helpers\/[^/]+\/inputs$/.test(url.pathname)) {
    const count = (name: string) => {
      try {
        return readdirSync(path.join(process.cwd(), name)).length;
      } catch {
        return null;
      }
    };
    appendFileSync(helperInputs, JSON.stringify(readdirSync(process.cwd()).map((name) => [name, count(name)])) + '\n');
  }
  const blocked = process.env.CH_TEST_NOVELTY_MUTATION_BLOCK;
  const fault = blocked && existsSync(blocked) ? readFileSync(blocked, 'utf8') : null;
  const interruptRecovery = fault === 'interrupt-recovery-deliver';
  const blockedOperation = fault === 'receipt-interrupt' ? 'cancel' : interruptRecovery ? 'deliver' : fault;
  if (
    blocked &&
    fault &&
    /^(?:deliver|finish|cancel)$/.test(url.pathname.split('/').at(-1) ?? '') &&
    url.pathname.startsWith('/v2/novelty/checks/') &&
    url.pathname.endsWith('/' + blockedOperation)
  ) {
    // Simulate an unavailable connection before the mutation reaches Fastify. The CLI repeats its
    // request in this process, and the next installed command can recover after the marker is removed.
    pending.end = ((body: Buffer) => {
      appendFileSync(
        blocked + '.observed',
        JSON.stringify({ path: url.pathname, key: JSON.parse(String(body)).idempotencyKey }) + '\n'
      );
      if (interruptRecovery) process.emit('SIGINT');
      pending.destroy(new Error('SYNTHETIC novelty mutation disconnected before commit'));
      return pending;
    }) as typeof pending.end;
  }
  if (fault === 'read-check' && /^\/v2\/novelty\/checks\/[^/]+$/u.test(url.pathname) && options.method === 'GET') {
    pending.end = (() => {
      pending.destroy(new Error('SYNTHETIC stored novelty check unavailable'));
      return pending;
    }) as typeof pending.end;
  }
  const verify = process.env.CH_TEST_INTERRUPT_VERIFICATION_FINISH;
  const verifyFault = verify && path.isAbsolute(verify) && existsSync(verify) ? readFileSync(verify, 'utf8') : null;
  const verifyFinish = url.pathname.startsWith('/v2/verify/checks/') && url.pathname.endsWith('/finish');
  if (
    verify &&
    verifyFinish &&
    verifyFault?.startsWith('before:') &&
    url.pathname !== verifyFault.slice('before:'.length)
  ) {
    pending.end = (() => {
      appendFileSync(verify + '.before', url.pathname + '\n');
      process.emit('SIGINT');
      pending.destroy(new Error('SYNTHETIC interrupted verification finish before commit'));
      return pending;
    }) as typeof pending.end;
  }
  // The real client uses on('response'), not the optional request callback. Withhold
  // that event itself so every consumer loses the same actual committed response.
  pending.emit = ((event: string | symbol, ...args: any[]) => {
    const response = args[0] as http.IncomingMessage;
    const claimMarker = process.env.CH_TEST_DROP_GUEST_CLAIM_ACK;
    if (
      event === 'response' &&
      claimMarker &&
      path.isAbsolute(claimMarker) &&
      existsSync(claimMarker) &&
      url.pathname === '/v2/guest/claim' &&
      response.statusCode === 200
    ) {
      response.once('end', () => {
        appendFileSync(claimMarker + '.observed', 'committed\n');
        emit('error', new Error('SYNTHETIC lost guest claim acknowledgment after commit'));
      });
      response.resume();
      return true;
    }
    if (event === 'response' && verify && verifyFault === 'after' && verifyFinish && response.statusCode === 200) {
      response.once('end', () => {
        appendFileSync(verify + '.observed', url.pathname + '\n');
        process.emit('SIGINT');
        emit('error', new Error('SYNTHETIC lost verification acknowledgment after server commit'));
      });
      response.resume();
      return true;
    }
    const marker = process.env.CH_TEST_DROP_FAILURE_ACK;
    if (
      event === 'response' &&
      marker &&
      path.isAbsolute(marker) &&
      url.pathname.endsWith('/failure') &&
      response.statusCode === 200 &&
      existsSync(marker)
    ) {
      response.once('end', () => {
        appendFileSync(
          marker + '.observed',
          JSON.stringify({ path: url.pathname, status: response.statusCode }) + '\n'
        );
        if (process.env.CH_TEST_INTERRUPT_AFTER_FAILURE_ACK === '1' && !interruptedAfterFailure) {
          interruptedAfterFailure = true;
          // Exercise the installed CLI's first-interrupt handler after durable server commit.
          process.emit('SIGINT');
        }
        emit('error', new Error('SYNTHETIC lost failure acknowledgment after server commit'));
      });
      response.resume();
      return true;
    }
    return emit(event, ...args);
  }) as typeof pending.emit;
  // HB32: every body the installed command sends the service (attempted or not), for a test that proves what never
  // leaves this machine. Wraps whatever write and end the request ends up with.
  const bodies = process.env.CH_TEST_SERVICE_BODIES;
  if (bodies && path.isAbsolute(bodies)) {
    const record = (chunk: unknown) => {
      if (typeof chunk === 'string' || chunk instanceof Uint8Array)
        appendFileSync(bodies, url.pathname + ' ' + Buffer.from(chunk).toString('base64') + '\n');
    };
    const write = pending.write.bind(pending);
    const end = pending.end.bind(pending);
    pending.write = ((chunk: unknown, ...rest: unknown[]) => {
      record(chunk);
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof pending.write;
    pending.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (typeof chunk !== 'function') record(chunk);
      return (end as (...args: unknown[]) => typeof pending)(chunk, ...rest);
    }) as typeof pending.end;
  }
  if (callback) pending.on('response', callback);
  return pending;
}) as typeof http.request;
const guarded = globalThis.fetch;
const paper = process.env.CH_TEST_PUBLICATION_PAPER;
if (paper) {
  const original = https.request;
  https.request = ((url: URL, options: HttpsRequestOptions, onResponse: (value: unknown) => void) => {
    const table = String(url) === 'https://example.com/record-table';
    if (!table && String(url) !== 'https://example.com/synthetic') return original(url, options, onResponse);
    const request = new EventEmitter() as EventEmitter & { end(): void };
    request.end = () =>
      queueMicrotask(() => {
        const body = table ? Buffer.from('Recorded lower bound: 10\n') : readFileSync(paper);
        const stream = Object.assign(Readable.from([body]), {
          statusCode: 200,
          headers: { 'content-type': table ? 'text/plain' : 'text/html' },
        });
        onResponse(stream);
      });
    return request;
  }) as typeof https.request;
  syncBuiltinESMExports();
}
globalThis.fetch = async (url, init) => {
  const address = String(url);
  const repositories = process.env.CH_TEST_PUBLICATION_GITHUB;
  if (repositories && /^https:\/\/api\.github\.com\/repos\/publication-fixture\/[a-z0-9-]+$/.test(address)) {
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'manual');
    const routes = JSON.parse(await fs.readFile(repositories, 'utf8'));
    const name = new URL(address).pathname.slice('/repos/'.length);
    const entry = routes[name];
    if (!entry || entry.private) return Response.json({ message: 'Not Found' }, { status: 404 });
    return Response.json({ id: entry.id, full_name: name, private: false, visibility: 'public' });
  }
  return guarded(url, init);
};

// Interrupt the test-owned CLI at the boundary between terminal adapter receipts and the pending journal.
const mutationBlock = process.env.CH_TEST_NOVELTY_MUTATION_BLOCK;
const receiptFault = mutationBlock && existsSync(mutationBlock) ? readFileSync(mutationBlock, 'utf8') : null;
if (receiptFault === 'receipt-crash' || receiptFault === 'receipt-interrupt') {
  const { default: promises } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const rename = promises.rename;
  const bothOutcomes = Promise.withResolvers<void>();
  let outcomes = 0;
  let pendingWrites = 0;
  promises.rename = async (source, destination) => {
    if (typeof destination === 'string' && destination.includes('/novelty-checks/')) {
      if (
        receiptFault === 'receipt-crash' &&
        destination.includes('/pending/') &&
        destination.endsWith('.json') &&
        ++pendingWrites === 2
      )
        process.kill(process.pid, 'SIGKILL');
      if (path.basename(destination) === 'outcome.json') {
        await rename(source, destination);
        if (++outcomes === 2) {
          if (receiptFault === 'receipt-interrupt') process.emit('SIGINT');
          bothOutcomes.resolve();
        }
        await bothOutcomes.promise;
        return;
      }
    }
    await rename(source, destination);
  };
  syncBuiltinESMExports();
}

// Under the novelty fixture, replay responses at the HTTPS boundary. The normal request builder,
// parsers, deadlines and assembled public input still run in the installed command.
{
  const screenRequest = https.request;
  https.request = ((url: URL, options: HttpsRequestOptions, respond: (response: http.IncomingMessage) => void) => {
    if (url.hostname !== 'api.datacite.org' || url.pathname !== '/dois') return screenRequest(url, options, respond);
    const request = new EventEmitter();
    return Object.assign(request, {
      end() {
        const response = Object.assign(Readable.from([Buffer.from('{"data":[]}')]), {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
        });
        queueMicrotask(() => respond(response as unknown as http.IncomingMessage));
      },
    });
  }) as typeof https.request;
  syncBuiltinESMExports();
}
if (process.env.CH_TEST_NOVELTY_REPLAY) {
  const { default: https } = await import('node:https');
  const { EventEmitter } = await import('node:events');
  const { syncBuiltinESMExports } = await import('node:module');
  const { Readable } = await import('node:stream');
  const { gzipSync } = await import('node:zlib');
  const fixtures = new URL('../fixtures/novelty-lookups/', import.meta.url);
  const metadata = JSON.parse(await fs.readFile(new URL('metadata.json', fixtures), 'utf8'));
  const atom = await fs.readFile(new URL('arxiv.xml', fixtures));
  const archive = gzipSync(Buffer.alloc(1024));
  const real = https.request;
  https.request = ((address: URL, options: HttpsRequestOptions, callback: (response: http.IncomingMessage) => void) => {
    const json = (body: unknown) => [Buffer.from(JSON.stringify(body)), 'application/json'] as const;
    const reply = (() => {
      switch (address.hostname) {
        case 'api.openalex.org':
          return json(metadata.openAlexWorks);
        case 'api.semanticscholar.org':
          return json(metadata.semanticSearch);
        case 'export.arxiv.org':
          return [atom, 'application/atom+xml'] as const;
        case 'api.zbmath.org':
          return json(metadata.zbmath);
        case 'api.stackexchange.com':
          return json(metadata.mathOverflow);
        case 'oeis.org':
          return json(metadata.oeis);
        // go-v2.66 (Batch D1): a DOI's registry record (any DOI), and no Zenodo record, never the live registries.
        case 'api.datacite.org': {
          if (address.pathname === '/dois') return json({ data: [] });
          const doi = decodeURIComponent(address.pathname.replace(/^\/dois\//, ''));
          return json({
            data: {
              id: doi,
              attributes: { doi, titles: [{ title: 'Synthetic registry record' }], publicationYear: 2026 },
            },
          });
        }
        case 'zenodo.org':
          return [Buffer.from('{}'), 'application/json', 404] as const;
        case 'codeload.github.com':
          return [archive, 'application/gzip'] as const;
        // 0.1.35: the trackers and lists a check reads hold nothing here. Other GitHub calls are not a lookup's.
        case 'api.github.com':
          if (address.pathname === '/search/repositories') return json({ total_count: 0, items: [] });
          return /^\/repos\/[^/]+\/[^/]+\/git\/trees\//.test(address.pathname) ? json({ tree: [] }) : null;
        case 'hexagonmath.org':
          return json({ works: [] });
        case 'raw.githubusercontent.com':
          return [Buffer.from('# Contents\n'), 'text/plain'] as const;
        case 'lefttosolve.com':
          return [Buffer.from('<!doctype html>'), 'text/html', 404] as const;
        // HB32 (go-v2.76): an open paper's PDF, written by the test that names it.
        case 'papers.example.org':
          return process.env.CH_TEST_NOVELTY_PDF
            ? ([readFileSync(process.env.CH_TEST_NOVELTY_PDF), 'application/pdf'] as const)
            : ([Buffer.from('<!doctype html>'), 'text/html'] as const);
        case 'example.com':
        case 'example.org':
        case 'www.example.org':
        case 'arxiv.org':
        case 'doi.org':
          return [Buffer.from('<!doctype html>'), 'text/html'] as const;
        default:
          return null;
      }
    })();
    if (!reply) return real(address, options, callback);
    appendFileSync(process.env.CH_TEST_NOVELTY_REPLAY!, address.hostname + '\n');
    const [body, contentType, status = 200] = reply as readonly [Buffer, string, number?];
    const request = new EventEmitter();
    return Object.assign(request, {
      end() {
        const response = Object.assign(Readable.from([body]), {
          statusCode: status,
          headers: { 'content-type': contentType },
        });
        queueMicrotask(() => callback(response as unknown as http.IncomingMessage));
      },
    });
  }) as unknown as typeof https.request;
  syncBuiltinESMExports();
}
