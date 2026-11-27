// SPDX-License-Identifier: Apache-2.0
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');

test('dev startup only takes over an idle Vite listener from this checkout', {
  skip: process.platform !== 'linux' || spawnSync('ss', ['-V']).error?.code === 'ENOENT',
}, async () => {
  const { reclaimDevPort } = await import('../dev-port.mjs');
  const root = await mkdtemp(join(tmpdir(), 'drive-dev-port-test-'));
  const vite = join(root, 'node_modules/vite/bin/vite.js');
  const other = join(root, 'other.cjs');
  const listener = `const http = require('node:http');
    const server = http.createServer((req, res) => res.end('ready'));
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));`;
  let active = true;
  const backend = createServer((_, res) => res.end(JSON.stringify({ open: true, client_connected: active })));
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const backendUrl = `http://127.0.0.1:${backend.address().port}`;
  const children = [];
  async function start(script) {
    const worker = spawn(process.execPath, [script], { cwd: root });
    children.push(worker);
    const [port] = await once(worker.stdout, 'data');
    return { worker, port: Number(port) };
  }
  try {
    await mkdir(dirname(vite), { recursive: true });
    await Promise.all([writeFile(vite, listener), writeFile(other, listener)]);

    const old = await start(vite);
    await assert.rejects(reclaimDevPort(root, old.port, backendUrl), /正在驾驶/);
    assert.equal(await (await fetch(`http://127.0.0.1:${old.port}`)).text(), 'ready');
    active = false;
    const exited = once(old.worker, 'exit');
    await reclaimDevPort(root, old.port, backendUrl);
    assert.deepEqual(await exited, [null, 'SIGTERM']);

    const unrelated = await start(other);
    await reclaimDevPort(root, unrelated.port, backendUrl);
    assert.equal(await (await fetch(`http://127.0.0.1:${unrelated.port}`)).text(), 'ready');
  } finally {
    for (const worker of children) worker.kill('SIGTERM');
    backend.close();
    await rm(root, { recursive: true, force: true });
  }
});
