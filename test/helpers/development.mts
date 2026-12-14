// Synthetic go-v2 wire fixtures and private homes only. No real receipt, account or provider access.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  researchContractRevision,
  researchOperations,
  researchErrorSchema,
  researchErrorStatus,
} from '@coldharvest/contracts/go-v2';
import { fixtureId } from '@coldharvest/contracts/go-v2/fixtures';
import { LAUNCH_CONTRIBUTION_VERSION } from '../../src/launch/commands.ts';
import { BYOK_VERSION } from '../../src/workflow/readiness.ts';

const protocol = researchOperations.devLogin.body.shape.protocol.value;
/** A new account: the service's defaults, and no answer to the solver-seed question yet. */
const settings = {
  revision: 1,
  preferences: {
    workTypes: ['open_problem'],
    fields: { selection: 'all_active' as const },
    providers: [{ provider: 'openai', mode: 'subscription' }],
    defaultProvider: 'openai',
    solverSeed: 'unset' as const,
  },
};
const configured = {
  revision: 2,
  preferences: {
    ...settings.preferences,
    providers: [{ provider: 'openai', mode: 'subscription' }],
    defaultProvider: 'openai',
    solverSeed: 'off' as const,
  },
};
const participant = { id: fixtureId(1), handle: 'synthetic-developer' };
const receipt = 'synthetic-development-receipt-'.padEnd(48, 'x');
const validUntil = '2100-01-01T00:00:00.000Z';
/** A development login's reply; `guest` reads the body as a guest login (which may carry the accepted Terms). */
export function loginReply(body: string, ready = false, guest = false) {
  const request = (guest ? researchOperations.guestLogin.body : researchOperations.devLogin.body).parse(
    JSON.parse(body)
  );
  return researchOperations.devLogin.response.parse({
    protocol,
    idempotencyKey: request.idempotencyKey,
    replayed: false,
    kind: 'local_development',
    participant,
    receipt,
    validUntil,
    settings: ready ? configured : settings,
    capabilities: { adminScout: false },
  });
}
/** The service's acknowledgement of a `setup`: the submitted choices under the next revision. */
export function settingsReply(body: string) {
  const request = researchOperations.settings.body.parse(JSON.parse(body));
  return researchOperations.settings.response.parse({
    protocol,
    idempotencyKey: request.idempotencyKey,
    replayed: false,
    settings: {
      revision: request.settings.baseRevision + 1,
      preferences: { ...settings.preferences, ...request.settings.change },
    },
  });
}
/** The answer to the session read every signed-in command starts with. */
export function sessionReply(ready = true) {
  return researchOperations.session.response.parse({
    protocol,
    participantId: participant.id,
    validUntil,
    serverTime: '2026-01-01T00:00:00.000Z',
    settings: ready ? configured : settings,
  });
}
/** A signed-in go-v2 account whose setup is complete, as `login` and `setup` leave it. */
export function configuredHome(home: string, config = path.join(home, '.config')) {
  const file = path.join(config, 'coldharvest', 'local-development', 'launch-accounts.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      active: participant.id,
      loginAttempt: null,
      accounts: [
        {
          accountId: participant.id,
          handle: participant.handle,
          receipt,
          validUntil,
          capabilities: { adminScout: false },
          settings: configured,
          keys: { openai: null, anthropic: null },
          disclosures: { contribution: LAUNCH_CONTRIBUTION_VERSION, byok: BYOK_VERSION },
        },
      ],
    }),
    { mode: 0o600 }
  );
  return file;
}
export function assertLoginRequest(line: string, withMedia = false) {
  const prefix = `POST /v2/dev/login ${withMedia ? 'application/json ' : ''}`;
  assert(line.startsWith(prefix), line);
  const body = JSON.parse(line.slice(prefix.length));
  researchOperations.devLogin.body.parse(body);
  assert.deepEqual(Object.keys(body).sort(), ['client', 'idempotencyKey', 'protocol']);
  assert.deepEqual(body.client, {
    name: 'coldharvest',
    version: '0.0.0-dev.0',
    contractRevision: researchContractRevision,
  });
}

export function noWebsiteReply(response: import('node:http').ServerResponse) {
  response.writeHead(researchErrorStatus.DEV_MODE_UNAVAILABLE, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify(
      researchErrorSchema.parse({
        protocol: 'go-v2',
        requestId: '00000000-0000-4000-8000-000000000009',
        error: {
          code: 'DEV_MODE_UNAVAILABLE',
          message: 'Website research is not enabled.',
          retryAfterSeconds: null,
          currentRevision: null,
        },
      })
    )
  );
}
