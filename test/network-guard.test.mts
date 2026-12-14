import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('test guard allows a loopback readiness listener but denies outbound sockets and DNS', async () => {
  const result = await promisify(execFile)(
    process.execPath,
    [
      '--import',
      fileURLToPath(new URL('./helpers/network-guard.mjs', import.meta.url)),
      '--input-type=module',
      '-e',
      `
      import net from 'node:net';
      import dns from 'node:dns';
      import assert from 'node:assert/strict';
      const server = net.createServer();
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      assert.throws(() => net.connect({ host: '127.0.0.1', port: server.address().port }), /disabled/);
      assert.throws(() => dns.lookup('example.com', () => {}), /disabled/);
      assert.throws(() => net.connect({ host: '8.8.8.8', port: 443 }), /disabled/);
      await new Promise(resolve => server.close(resolve));
      console.log('guarded');
    `,
    ],
    { env: { PATH: process.env.PATH }, timeout: 15000 }
  );
  assert.equal(result.stdout.trim(), 'guarded');
});
