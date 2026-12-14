import { lookup } from 'node:dns';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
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
}
export interface LookupReply {
  readonly status: number;
  readonly url: URL;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}
export type LookupReader = (url: URL, options: LookupOptions) => Promise<LookupReply>;

function connect(url: URL, accept: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const connection = request(
      url,
      {
        method: 'GET',
        signal,
        agent: false,
        headers: { accept, 'user-agent': lookupAgent, 'accept-encoding': 'gzip, deflate, br' },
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

export const readPublicLookup: LookupReader = async (initial, options) => {
  options.signal.throwIfAborted();
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 7000)]);
  let destination = publicReference(initial.href);
  try {
    for (let redirect = 0; redirect <= 4; redirect++) {
      signal.throwIfAborted();
      if (!destination) throw new LookupUnavailable('Source did not resolve to a public HTTPS address.');
      options.beforeRequest?.(destination);
      const response = await connect(destination, options.accept, signal);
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
