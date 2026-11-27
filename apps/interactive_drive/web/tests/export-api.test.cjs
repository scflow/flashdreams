// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdtemp, mkdir, writeFile, symlink, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

test('local export API requires its session token, rejects cross-site requests and serves bounded ranges', async () => {
  const { createExportHandler } = await import('../export-api.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'drive-export-api-'));
  const root = join(directory, 'exports');
  await mkdir(join(root, 'drive-test'), { recursive: true });
  await writeFile(join(root, 'drive-test.zip'), '0123456789');
  await writeFile(join(root, 'drive-test', 'manifest.json'), JSON.stringify({ frame_count: 2, fps: 10, status: 'ready' }));
  await writeFile(join(directory, 'outside.zip'), 'private');
  await symlink(join(directory, 'outside.zip'), join(root, 'drive-outside.zip'));
  const { handler, token } = createExportHandler({ root });
  const server = createServer((req, res) => { void handler(req, res, () => { res.writeHead(404); res.end(); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    assert.equal((await fetch(`${url}/api/drive-exports`)).status, 401);
    assert.equal((await fetch(`${url}/api/drive-exports`, { headers: { ...headers, Origin: 'https://untrusted.example' } })).status, 403);
    const listing = await (await fetch(`${url}/api/drive-exports`, { headers })).json();
    assert.equal(listing.recordings.length, 1);
    const response = await fetch(`${url}/api/drive-exports/drive-test.zip`, { headers: { ...headers, Range: 'bytes=2-5' } });
    assert.equal(response.status, 206); assert.equal(await response.text(), '2345');
    assert.equal(response.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal((await fetch(`${url}/api/drive-exports/drive-outside.zip`, { headers })).status, 400);
    assert.equal((await fetch(`${url}/api/drive-exports/drive-test.zip`, { headers: { ...headers, Range: 'bytes=100-200' } })).status, 416);
    const invalid = await fetch(`${url}/api/comparison/render`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ right: '../outside' }) });
    assert.equal(invalid.status, 400);
  } finally { await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('launcher API accepts direct Tailnet IP access and checks source, destination, origin and token', async () => {
  const { createExportHandler } = await import('../export-api.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'drive-tailnet-api-'));
  const ipv4 = '100.76.80.99';
  const ipv6 = 'fd7a:115c:a1e0::1234';
  const { handler, token } = createExportHandler({ launcher: { pack: directory }, tailnetAddresses: () => [ipv4, ipv6] });
  try {
    await writeFile(join(directory, 'index.json'), '[{"source":"11111111","clip_id":"scene"}]');
    async function scenes({ localAddress = ipv4, remoteAddress = '::ffff:100.81.2.3', host = ipv4 + ':5173', origin, authorization = 'Bearer ' + token } = {}) {
      let status;
      const req = { url: '/api/launcher/scenes', method: 'GET', headers: { host, origin, authorization }, socket: { remoteAddress, localAddress } };
      await handler(req, { writeHead(code) { status = code; }, end() {} }, () => assert.fail('launcher handler skipped'));
      return status;
    }
    assert.equal(await scenes({ origin: 'http://' + ipv4 + ':5173' }), 200);
    assert.equal(await scenes({ localAddress: ipv6, remoteAddress: 'fd7a:115c:a1e0::abcd', host: '[' + ipv6 + ']:5173' }), 200);
    assert.equal(await scenes({ remoteAddress: '192.168.31.44' }), 403);
    assert.equal(await scenes({ localAddress: '192.168.31.149' }), 403);
    assert.equal(await scenes({ host: 'untrusted.example:5173' }), 403);
    assert.equal(await scenes({ origin: 'http://' + ipv4 + ':8000' }), 403);
    assert.equal(await scenes({ authorization: '' }), 401);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('HTTPS Serve accepts the configured host through a local proxy and rejects forged or public forwarding', async () => {
  const { createExportHandler } = await import('../export-api.mjs');
  const httpsHost = 'drive-test.example.ts.net';
  const { handler } = createExportHandler({ httpsHost });
  const host = httpsHost + ':8443';
  const serveHeaders = { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'x-forwarded-for': '100.81.2.3' };
  async function status(headers = {}, remoteAddress = '127.0.0.1') {
    let code;
    const req = { url: '/api/launcher/status', method: 'GET', headers: { ...serveHeaders, ...headers }, socket: { remoteAddress, localAddress: '127.0.0.1' } };
    await handler(req, { writeHead(value) { code = value; }, end() {} }, () => assert.fail('launcher handler skipped'));
    return code;
  }
  assert.equal(await status({ origin: 'https://' + host }), 401); // Passes the network and origin checks, still requires a token.
  assert.equal(await status({ origin: 'http://' + host }), 403);
  assert.equal(await status({ 'x-forwarded-proto': 'http' }), 403);
  assert.equal(await status({ 'x-forwarded-for': '192.168.31.149' }), 403);
  assert.equal(await status({ 'tailscale-funnel-request': '?1' }), 403);
  assert.equal(await status({}, '100.81.2.3'), 403);
});
