// Bounded HTTP(S) transport for the service contract and legacy bootstrap tests. The installed CLI uses its fixed
// build-time endpoint: plain http for the local development backend, https (with the platform's certificate checks
// left on) for a release build.
// Tests substitute a transport or a local test server through this interface, never through a
// user-facing option or environment variable.
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';

export interface HttpReply {
  readonly status: number;
  // The media type without parameters, lower-cased (e.g. "application/json"), or null.
  readonly mediaType: string | null;
  // The X-Request-Id response header as sent; untrusted until validated.
  readonly requestIdHeader: string | null;
  // go-v2.30: the X-ColdHarvest-Contract response header as sent (the server's newest revision); untrusted.
  readonly contractHeader?: string | null;
  // go-v2.83: the X-ColdHarvest-Release header as sent (the newest `ch` release's version number); untrusted.
  readonly releaseHeader?: string | null;
  // go-v2.79: the X-ColdHarvest-Served-Contract header (the revision a signed-in request was served under); untrusted.
  readonly servedContractHeader?: string | null;
  // go-v2.54 (#164): the X-ColdHarvest-Maintenance header (a scheduled window, `startsAt/endsAt`); untrusted.
  readonly maintenanceHeader?: string | null;
  readonly retryAfterHeader?: string | null;
  // The bounded response body as raw bytes; callers validate it before trusting any content.
  readonly body: Uint8Array;
}

// `malformed`: something answered, but not with HTTP (for example another program on the port).
// `broken_body`: an HTTP reply started, then its body framing was invalid.
export type TransportFailure =
  | 'refused'
  | 'timeout'
  | 'disconnected'
  | 'too_large'
  | 'aborted'
  | 'malformed'
  | 'broken_body'
  | 'network';

export class TransportError extends Error {
  readonly failure: TransportFailure;
  // A system error code such as EHOSTUNREACH, when one explains the failure.
  readonly code: string | null;
  /** Whether reply headers had arrived: a disconnect before them left no reply at all (#156 H7). */
  readonly afterReply: boolean;
  /** How many times the request was sent again before this failure (#156 H8: an upload chunk's resends). */
  readonly resends: number;
  /** What `resends` counts: a launch upload chunk, or (verification) any request. */
  readonly resent: 'upload' | 'request';
  constructor(
    failure: TransportFailure,
    code: string | null = null,
    afterReply = false,
    resends = 0,
    resent: 'upload' | 'request' = 'upload'
  ) {
    super(`HTTP transport failed: ${failure}${code ? ` (${code})` : ''}`);
    this.failure = failure;
    this.code = code;
    this.afterReply = afterReply;
    this.resends = resends;
    this.resent = resent;
  }
}

/**
 * c#160: certificate verification and protocol-agreement failures. Sending again changes none of these; a dropped or
 * interrupted TLS connection (an unexpected EOF, an internal-error alert, a bad record) is not among them.
 */
const securityCodes: ReadonlySet<string> = new Set([
  // Node's certificate verification (OpenSSL X509 results, as Node names them).
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_CRL',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_SIGNATURE_FAILURE',
  'CRL_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'CRL_NOT_YET_VALID',
  'CRL_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'INVALID_CA',
  'PATH_LENGTH_EXCEEDED',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  // No protocol both sides speak (or not TLS at all on that port).
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_UNSUPPORTED_PROTOCOL',
  'ERR_SSL_NO_PROTOCOLS_AVAILABLE',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
  // A handshake this client's security settings refuse whatever the moment.
  'ERR_SSL_DH_KEY_TOO_SMALL',
  'ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED',
  'ERR_SSL_UNSUPPORTED_SAFE_RENEGOTIATION',
  // The service's fixed refusal of this handshake: no common parameters, or its own refusal of the certificates.
  // OpenSSL 3 (the pinned Node's) names the SSLv3-era alerts `SSL/TLS`; older builds `SSLV3`.
  'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_SSL/TLS_ALERT_ILLEGAL_PARAMETER',
  'ERR_SSL_SSL/TLS_ALERT_BAD_CERTIFICATE',
  'ERR_SSL_SSL/TLS_ALERT_UNSUPPORTED_CERTIFICATE',
  'ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_REVOKED',
  'ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_EXPIRED',
  'ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_UNKNOWN',
  'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_SSLV3_ALERT_ILLEGAL_PARAMETER',
  'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE',
  'ERR_SSL_SSLV3_ALERT_UNSUPPORTED_CERTIFICATE',
  'ERR_SSL_SSLV3_ALERT_CERTIFICATE_REVOKED',
  'ERR_SSL_SSLV3_ALERT_CERTIFICATE_EXPIRED',
  'ERR_SSL_SSLV3_ALERT_CERTIFICATE_UNKNOWN',
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
  'ERR_SSL_TLSV1_ALERT_ACCESS_DENIED',
  'ERR_SSL_TLSV1_ALERT_INSUFFICIENT_SECURITY',
  'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL',
  'ERR_SSL_TLSV1_UNRECOGNIZED_NAME',
  // The service asks for a client certificate, which this client never has.
  'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED',
]);
/** c#160: a `network` failure that is the connection's security, not its reach: nothing retries it. */
export function securityFailure(error: TransportError): boolean {
  return error.failure === 'network' && securityCodes.has(error.code ?? '');
}

/**
 * The last words of a connection-failure message: whether the client already sent the request again (#156 H8). A
 * launch upload chunk counts every send, after a dropped connection or a throttle wait; verification counts every
 * request it sent again in its retry window.
 */
export function automaticRetryWords(error: TransportError): string {
  if (!error.resends) return 'No automatic retry was made.';
  return (
    (error.resent === 'request' ? 'The request was sent again ' : 'An upload was sent again ') +
    (error.resends === 1 ? 'once' : error.resends + ' times') +
    '; no further automatic retry was made.'
  );
}

export interface HttpTransport {
  // Sends exactly one JSON POST and reads a bounded reply. Rejects with TransportError on connection
  // failure, timeout, disconnection, oversize body, or abort; never retries and never follows a redirect.
  postJson(url: URL, body: string, signal: AbortSignal): Promise<HttpReply>;
}

export interface HttpClient {
  request(
    url: URL,
    message: {
      readonly method: 'GET' | 'POST' | 'PUT';
      readonly body: Uint8Array | null;
      readonly headers: Readonly<Record<string, string>>;
      readonly maxResponseBytes?: number;
    },
    signal: AbortSignal
  ): Promise<HttpReply>;
}

export interface TransportLimits {
  // One deadline for connecting, sending, and receiving the whole body.
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
}

export const DEFAULT_LIMITS: TransportLimits = Object.freeze({ timeoutMs: 10_000, maxBodyBytes: 64 * 1024 });

function header(value: string | string[] | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

export function createNodeTransport(limits: TransportLimits = DEFAULT_LIMITS): HttpTransport {
  const client = createNodeHttpClient(limits);
  return {
    postJson(url, body, signal) {
      return client.request(
        url,
        {
          method: 'POST',
          body: Buffer.from(body),
          headers: { 'content-type': 'application/json', accept: 'application/json' },
        },
        signal
      );
    },
  };
}

/**
 * #192: a proxy named in the environment carries the request (HTTPS_PROXY for https, HTTP_PROXY for http, in either
 * spelling, NO_PROXY honoured), as on a network whose only way out is its proxy. Node's agent
 * tunnels https with CONNECT, so the origin's certificate is still checked end to end. A loopback address (the local
 * development backend) never goes through a proxy. Each request still gets its own agent, so no keep-alive socket
 * lingers.
 */
export function proxyAgent(url: URL, env: Readonly<NodeJS.ProcessEnv>): http.Agent | false {
  const secure = url.protocol === 'https:';
  const proxy = secure ? env.https_proxy || env.HTTPS_PROXY : env.http_proxy || env.HTTP_PROXY;
  if (!proxy || loopbackHost(url.hostname)) return false;
  const bypass = env.no_proxy || env.NO_PROXY;
  const proxyEnv = { [secure ? 'HTTPS_PROXY' : 'HTTP_PROXY']: proxy, ...(bypass ? { NO_PROXY: bypass } : {}) };
  return new (secure ? https.Agent : http.Agent)({ proxyEnv, keepAlive: false });
}
function loopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

export function createNodeHttpClient(
  limits: TransportLimits = DEFAULT_LIMITS,
  env: Readonly<NodeJS.ProcessEnv> = process.env
): HttpClient {
  return {
    request(url, message, signal) {
      return new Promise<HttpReply>((resolve, reject) => {
        const maxBodyBytes = Math.min(limits.maxBodyBytes, message.maxResponseBytes ?? limits.maxBodyBytes);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          reject(new TransportError('network', 'UNSUPPORTED_PROTOCOL'));
          return;
        }
        // Cancelled before it started: open no connection at all.
        if (signal.aborted) {
          reject(new TransportError('aborted'));
          return;
        }
        let settled = false;
        // #192: the connections this request's agent opened. Through a proxy, Node attaches the socket to the request
        // only once CONNECT and the tunnelled handshake finish, so destroying the request alone would leave a stalled
        // proxy's socket open (and the process alive) after the deadline or a cancellation.
        const opened: Duplex[] = [];
        const finish = (error: TransportError | null, reply?: HttpReply) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          signal.removeEventListener('abort', onAbort);
          if (error) {
            request.destroy();
            for (const socket of opened) socket.destroy();
            reject(error);
          } else if (reply) resolve(reply);
        };
        const onAbort = () => finish(new TransportError('aborted'));
        const deadline = setTimeout(() => finish(new TransportError('timeout')), limits.timeoutMs);
        let request: http.ClientRequest;
        try {
          // A proxy setting Node refuses (ERR_PROXY_INVALID_CONFIG) fails here, as a code only: its message would carry
          // the proxy address, credentials included.
          const agent = proxyAgent(url, env);
          if (agent) {
            const connect = agent.createConnection.bind(agent);
            agent.createConnection = (options, callback) => {
              const socket = connect(options, callback);
              if (socket) opened.push(socket);
              return socket;
            };
          }
          request = (url.protocol === 'https:' ? https : http).request(url, {
            method: message.method,
            // Certificates are always verified, whatever NODE_TLS_REJECT_UNAUTHORIZED the process inherited.
            ...(url.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
            // A fresh connection that closes afterwards (through the environment's proxy, if one applies); no
            // pooled keep-alive socket lingers.
            agent,
            headers: {
              ...message.headers,
              ...(message.body === null ? {} : { 'content-length': message.body.byteLength }),
            },
          });
        } catch (error) {
          settled = true;
          clearTimeout(deadline);
          reject(new TransportError('network', (error as NodeJS.ErrnoException).code ?? null));
          return;
        }
        request.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'ECONNREFUSED') finish(new TransportError('refused', error.code));
          else if (error.code === 'ECONNRESET' || error.code === 'EPIPE')
            finish(new TransportError('disconnected', error.code, responded));
          // Node's HTTP parser rejected what came back: no HTTP reply at all, or one whose body broke off.
          else if (error.code?.startsWith('HPE_'))
            finish(new TransportError(responded ? 'broken_body' : 'malformed', error.code));
          else finish(new TransportError('network', error.code ?? null));
        });
        let responded = false;
        request.on('response', (response) => {
          responded = true;
          const declared = Number(response.headers['content-length']);
          if (Number.isFinite(declared) && declared > maxBodyBytes) {
            finish(new TransportError('too_large'));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBodyBytes) finish(new TransportError('too_large'));
            else chunks.push(chunk);
          });
          response.on('aborted', () => finish(new TransportError('disconnected', null, true)));
          response.on('error', () => finish(new TransportError('disconnected', null, true)));
          response.on('end', () => {
            if (!response.complete) {
              finish(new TransportError('disconnected', null, true));
              return;
            }
            const type = header(response.headers['content-type']);
            finish(null, {
              status: response.statusCode ?? 0,
              mediaType: type ? (type.split(';')[0]?.trim().toLowerCase() ?? null) : null,
              requestIdHeader: header(response.headers['x-request-id']),
              contractHeader: header(response.headers['x-coldharvest-contract']),
              releaseHeader: header(response.headers['x-coldharvest-release']),
              servedContractHeader: header(response.headers['x-coldharvest-served-contract']),
              retryAfterHeader: header(response.headers['retry-after']),
              maintenanceHeader: header(response.headers['x-coldharvest-maintenance']),
              body: new Uint8Array(Buffer.concat(chunks)),
            });
          });
        });
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        request.end(message.body);
      });
    },
  };
}
