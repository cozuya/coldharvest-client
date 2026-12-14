// Preloaded into CLI subprocesses by tests (node --import). The shipped CLI only ever connects to its
// compiled-in http://127.0.0.1:3030. This test-only hook points that connection at the fixture server
// on CH_TEST_BACKEND_PORT (refusing it when no fixture is set) and records and refuses every other
// socket, hostname lookup, or fetch in CH_TEST_NETWORK_MARKER.
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

// With CH_TEST_GUARD_SKIP_NPM=1 the npm CLI itself (started by the code under test to pack or install)
// may reach the registry and its cache; only the client's own connections are guarded then.
const npmCli = /^(?:npm|npm-cli\.js)$/.test(path.basename(process.argv[1] ?? ''));
const skip = process.env.CH_TEST_GUARD_SKIP_NPM === '1' && npmCli;
const port = Number(process.env.CH_TEST_BACKEND_PORT);
const marker = process.env.CH_TEST_NETWORK_MARKER;
function refuse(what) {
  if (marker) fs.appendFileSync(marker, `${what}\n`);
  throw new Error(`Network access is disabled in this test (${what}).`);
}
const connect = net.Socket.prototype.connect;
const lookup = dns.lookup;
if (!skip) install();
function install() {
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (
      port > 0 &&
      options &&
      typeof options === 'object' &&
      Number(options.port) === 3030 &&
      options.host === '127.0.0.1'
    ) {
      options.port = port;
      return connect.apply(this, args);
    }
    return refuse(`connect ${JSON.stringify(options)}`);
  };
  // The native sandbox readiness check listens on an ephemeral loopback port.
  // Node resolves even this literal when binding. Permit that local lookup;
  // Socket.connect below still denies every non-backend connection.
  dns.lookup = (hostname, ...args) => (hostname === '127.0.0.1' ? lookup(hostname, ...args) : refuse('dns.lookup'));
  dns.promises.lookup = async () => refuse('dns.promises.lookup');
  globalThis.fetch = async () => refuse('fetch');
}
