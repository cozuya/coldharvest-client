// A stand-in for the local backend in its own process, so tests may block on synchronous subprocesses
// while it answers. Every request is recorded as "METHOD URL BODY". A development login is answered with a
// synthetic go-v2 receipt, the session read with a configured account, a settings change as accepted, the stage
// estimates with none, and a start with a refusal: this server has no research policies. Prints the listening port on its first line.
import fs from 'node:fs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { researchOperations } from '@coldharvest/contracts/go-v2';
import { loginReply, sessionReply, noWebsiteReply, settingsReply } from './development.mts';

const record = process.argv[2];
const server = http.createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', () => {
    fs.appendFileSync(record, `${JSON.stringify(`${request.method} ${request.url} ${body}`)}\n`);
    if (request.url === '/v2/dev/account-authorization') {
      noWebsiteReply(response);
      return;
    }
    if (request.url === '/v2/session') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(sessionReply()));
      return;
    }
    if (request.url === '/v2/settings' && request.method === 'POST') {
      // #157: a start first switches a configured account's solver seed on, as the service accepts it.
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(settingsReply(body)));
      return;
    }
    if (request.url === '/v2/estimates/stages') {
      // go-v2.53 (#162): no finished runs to estimate from.
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ protocol: sessionReply().protocol, estimates: [] }));
      return;
    }
    if (request.url === '/v2/workflows/latest' || /^\/v2\/workflows\/latest\?slot=[2-5]$/.test(request.url)) {
      // This account has never started an attempt.
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ protocol: sessionReply().protocol, workflow: null }));
      return;
    }
    if (request.url === '/v2/target-requests') {
      const start = researchOperations.startGo.body.parse(JSON.parse(body));
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          protocol: start.protocol,
          error: {
            code: 'POLICY_UNAVAILABLE',
            message: 'Synthetic server has no research policies.',
            retryAfterSeconds: null,
            currentRevision: null,
          },
          requestId: randomUUID(),
        })
      );
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(loginReply(body)));
  });
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
