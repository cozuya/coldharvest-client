import { lookup } from 'node:dns';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliDecompressSync, unzipSync } from 'node:zlib';
import { packageVersion } from '../context.ts';
import { httpUrlSchema } from '@coldharvest/contracts/go-v2';

const lookupAgent = `ColdHarvest/${packageVersion()} (research client; +https://coldharvest.io)`;

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  blocked.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicLookupAddress(address: string): boolean {
  if (address.includes('%')) return false;
  const family = isIP(address);
  // Reject IPv4-mapped, scoped and translated IPv6 as well as all local/special ranges.
  if (family === 6) return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return family === 4 && !blocked.check(address, 'ipv4');
}

export class LookupUnavailable extends Error {
  readonly status: number | null;
  readonly retryAfter: string | null;
  readonly hostname: string | null;
  constructor(
    message: string,
    status: number | null = null,
    retryAfter: string | null = null,
    hostname: string | null = null
  ) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
    this.hostname = hostname;
  }
}

/** Normalize a returned reference. HTTP leads are upgraded before any request. */
export function publicReference(value: unknown, base?: URL): URL | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol === 'http:') url.protocol = 'https:';
    if (!httpUrlSchema.safeParse(url.href).success || url.port) return null;
    const name = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (isIP(name)) return isPublicLookupAddress(name) ? url : null;
    if (!name.includes('.') || /(?:^|\.)(?:localhost|local|internal|test|invalid|onion|example)$/.test(name))
      return null;
    return url;
  } catch {
    return null;
  }
}

export interface LookupOptions {
  readonly maxBytes: number;
  readonly accept: string;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  readonly acceptStatus?: readonly number[];
  readonly beforeRequest?: (url: URL) => void;
  /** A person's own key, sent as a bearer token to exactly this host and to no address it redirects to elsewhere. */
  readonly bearer?: { readonly host: string; readonly key: string };
}
export interface LookupReply {
  readonly status: number;
  readonly url: URL;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}
export type LookupReader = (url: URL, options: LookupOptions) => Promise<LookupReply>;

/**
 * go-v2.68 (Batch F): the hosts whose robots.txt asks for a delay between requests, and that delay. Zenodo's asks for
 * ten seconds (and disallows its `/api` but for a record's files, so a record is read from its page).
 */
export const crawlDelays: ReadonlyMap<string, number> = new Map([['zenodo.org', 10_000]]);

const pacedReaders = new WeakSet<LookupReader>();
/**
 * A reader that asks such a host one request at a time, each starting at least its delay after the previous one
 * ended (a redirect it follows is part of the same request). Other hosts are read at once. Everything that shares the
 * returned reader shares its pace; a reader that is already paced is returned as it is.
 */
export function pacedReader(read: LookupReader, delays: ReadonlyMap<string, number> = crawlDelays): LookupReader {
  if (pacedReaders.has(read)) return read;
  const ended = new Map<string, number>();
  const queues = new Map<string, Promise<unknown>>();
  const paced: LookupReader = (url, options) => {
    const host = url.hostname
      .toLowerCase()
      .replace(/\.$/u, '')
      .replace(/^www\./u, '');
    const spacing = delays.get(host);
    if (spacing === undefined) return read(url, options);
    const turn = (queues.get(host) ?? Promise.resolve()).then(async () => {
      const wait = (ended.get(host) ?? -Infinity) + spacing - performance.now();
      if (wait > 0) await delay(wait, undefined, { signal: options.signal });
      try {
        return await read(url, options);
      } finally {
        ended.set(host, performance.now());
      }
    });
    queues.set(
      host,
      turn.catch(() => undefined)
    );
    return turn;
  };
  pacedReaders.add(paced);
  return paced;
}

/**
 * What a check's lookups and lanes share: one pace for the hosts that ask for a crawl delay, and no further request to
 * a host during its rate-limit pause (checked when a queued request's turn comes). A reader made
 * by `pacedReader` is returned as it is.
 */
export function politeReader(read: LookupReader, delays: ReadonlyMap<string, number> = crawlDelays): LookupReader {
  return pacedReaders.has(read) ? read : pacedReader(throttledReader(read), delays);
}

const openAlexHost = 'api.openalex.org';
/**
 * 0.1.35: OpenAlex read with a person's own key, when there is one. A key it refuses is said once (`refused`) and left
 * out from then on, so a mistyped one never costs the check its OpenAlex searches.
 */
export function openAlexReader(read: LookupReader, key: string | null, refused: () => void): LookupReader {
  let usable = key !== null;
  return async (url, options) => {
    if (!usable || url.hostname !== openAlexHost) return read(url, options);
    try {
      const reply = await read(url, { ...options, bearer: { host: openAlexHost, key: key! } });
      // Research keeps what a lookup returns, so a reply that repeats the key is not used.
      if (reply.body.includes(key!) || reply.url.href.includes(key!))
        throw new LookupUnavailable('The response could not be kept.');
      return reply;
    } catch (error) {
      if (
        !(error instanceof LookupUnavailable) ||
        (error.status !== 401 && error.status !== 403) ||
        // A refusal by an address OpenAlex sent the request on to, which was never given the key.
        (error.hostname !== null && error.hostname !== openAlexHost)
      )
        throw error;
      if (usable) refused();
      usable = false;
      return read(url, options);
    }
  };
}

export function lookupRetryAt(retryAfter: string | null) {
  const now = Date.now();
  const value = retryAfter?.trim() ?? '';
  // Date.parse also accepts malformed delays such as "-1" as dates.
  const until = /^\d+$/u.test(value)
    ? now + Number(value) * 1000
    : /^[a-z]{3,9}[, ]/iu.test(value)
      ? Date.parse(value)
      : NaN;
  return Math.min(Number.isNaN(until) ? now + 60_000 : until, now + 15 * 60_000);
}

/** A shared reader pauses only the host that answered 429 or asked to be retried later. */
export function throttledReader(read: LookupReader): LookupReader {
  const throttled = new Map<string, number>();
  const key = (host: string) => host.toLowerCase().replace(/\.$/u, '');
  return async (url, options) => {
    if ((throttled.get(key(url.hostname)) ?? 0) > Date.now())
      throw new LookupUnavailable(
        'Rate limited by this host. Remaining same-host requests were omitted.',
        null,
        null,
        url.hostname
      );
    try {
      return await read(url, options);
    } catch (error) {
      // A refused key says nothing about how often the host may be asked: it is asked again without one.
      const keyRefused = options.bearer && error instanceof LookupUnavailable && /^40[13]$/u.test(String(error.status));
      if (error instanceof LookupUnavailable && !keyRefused && (error.status === 429 || error.retryAfter !== null))
        throttled.set(key(error.hostname ?? url.hostname), lookupRetryAt(error.retryAfter));
      throw error;
    }
  };
}

/** The headers of one request: the key goes only to its own host, over HTTPS at the usual port. */
export const lookupHeaders = (url: URL, accept: string, bearer?: LookupOptions['bearer']) => ({
  accept,
  'user-agent': lookupAgent,
  'accept-encoding': 'gzip, deflate, br',
  ...(bearer &&
    url.protocol === 'https:' &&
    url.hostname === bearer.host &&
    url.port === '' && { authorization: 'Bearer ' + bearer.key }),
});

function connect(
  url: URL,
  { accept, bearer }: Pick<LookupOptions, 'accept' | 'bearer'>,
  signal: AbortSignal
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const connection = request(
      url,
      {
        method: 'GET',
        signal,
        agent: false,
        headers: lookupHeaders(url, accept, bearer),
        // Select a public address in the lookup that the socket actually uses.
        // Resolving separately and then reconnecting by name would allow DNS rebinding.
        family: 0,
        lookup(hostname, options, callback) {
          lookup(hostname, { all: true }, (error, addresses) => {
            if (error) return callback(error, '', 0);
            const publicAddresses = addresses.filter(({ address }) => isPublicLookupAddress(address));
            const selected = publicAddresses.find(({ family }) => family === 4) ?? publicAddresses[0];
            if (!selected)
              return callback(Object.assign(new Error('No public DNS address.'), { code: 'LOOKUP_PRIVATE' }), '', 0);
            if (options.all) callback(null, publicAddresses);
            else callback(null, selected.address, selected.family);
          });
        },
      },
      resolve
    );
    connection.once('error', reject);
    connection.end();
  });
}

async function collect(response: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const declared = Number(response.headers['content-length']);
  if (declared > maxBytes) {
    response.destroy();
    throw new LookupUnavailable('Response exceeded the lookup size limit.');
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    signal.throwIfAborted();
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new LookupUnavailable('Response exceeded the lookup size limit.');
    chunks.push(bytes);
  }
  const bytes = Buffer.concat(chunks, size);
  switch (response.headers['content-encoding']?.toLowerCase()) {
    case undefined:
    case 'identity':
      return bytes;
    case 'gzip':
    case 'deflate':
      return unzipSync(bytes, { maxOutputLength: maxBytes });
    case 'br':
      return brotliDecompressSync(bytes, { maxOutputLength: maxBytes });
    default:
      throw new LookupUnavailable('Response used an unsupported content encoding.');
  }
}

/** A site no lookup asks, as an address given or one redirected to. */
const neverRead = /(?:^|\.)worldresearchstate\.com\.?$/iu;

export const readPublicLookup: LookupReader = async (initial, options) => {
  options.signal.throwIfAborted();
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 7000)]);
  let destination = publicReference(initial.href);
  try {
    for (let redirect = 0; redirect <= 4; redirect++) {
      signal.throwIfAborted();
      if (!destination) throw new LookupUnavailable('Source did not resolve to a public HTTPS address.');
      if (neverRead.test(destination.hostname)) throw new LookupUnavailable('ColdHarvest does not read this site.');
      options.beforeRequest?.(destination);
      const response = await connect(destination, options, signal);
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.destroy();
        destination = publicReference(response.headers.location, destination);
        continue;
      }
      if (status !== 200 && !options.acceptStatus?.includes(status)) {
        response.destroy();
        throw new LookupUnavailable(
          status === 401 || status === 403 ? `Access was refused (HTTP ${status}).` : `HTTP ${status}.`,
          status,
          response.headers['retry-after'] ?? null,
          destination.hostname
        );
      }
      const body = await collect(response, options.maxBytes, signal);
      signal.throwIfAborted();
      return { status, url: destination, headers: response.headers, body };
    }
    throw new LookupUnavailable('Public source exceeded the redirect limit.');
  } catch (error) {
    options.signal.throwIfAborted();
    if (error instanceof LookupUnavailable) throw error;
    if (signal.aborted) throw new LookupUnavailable('Lookup timed out.');
    if ((error as NodeJS.ErrnoException).code === 'LOOKUP_PRIVATE')
      throw new LookupUnavailable('Source did not resolve to a public HTTPS address.');
    throw new LookupUnavailable('Public source could not be reached or its response could not be read.');
  }
};
