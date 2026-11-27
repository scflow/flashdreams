// SPDX-License-Identifier: Apache-2.0
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');

test('launcher switches scenes in place, restarts for changed model settings, and protects active drives', async () => {
  const { createLauncher } = await import('../launcher.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'drive-launch-test-'));
  const script = join(dir, 'worker.sh');
  const server = createServer((_, res) => res.end('{"open":true,"client_connected":true}'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const manager = createLauncher(dir, { pack: dir, script, backend: 'http://127.0.0.1:' + port });
  const first = { id: '11111111', views: 4, steps: 2 };
  const second = { ...first, id: '22222222' };
  const official = { id: '33333333', views: 6, steps: 1 };
  try {
    await writeFile(join(dir, 'index.json'), JSON.stringify([first, second].map(({id}) => ({source: id, clip_id: 'clip-' + id, opening_frames: 5}))));
    assert.equal((await manager.scenes()).length, 2);
    await writeFile(join(dir, 'official-scenes.json'), JSON.stringify([{ source: official.id, clip_id: 'clip-' + official.id, name: '官方场景', fps: 30 }]));
    assert.deepEqual((await manager.scenes()).at(-1), { id: official.id, clip: 'clip-' + official.id, name: '官方场景', official: true, fps: 30, openingFrames: 1 });
    await writeFile(script, 'exec node worker.cjs "$@"\n');
    await writeFile(join(dir, 'worker.cjs'), `
      const fs = require('node:fs'), path = require('node:path');
      const args = process.argv.slice(2), dir = process.env.FLASHDREAMS_LAUNCH_DIR;
      if (fs.existsSync('fail')) {
        console.error('worker failed before ready');
        process.exit(1);
      }
      fs.writeFileSync('worker-pid', String(process.pid));
      process.on('SIGTERM', () => {
        console.error('torch.distributed.elastic.multiprocessing.api.SignalException: Process '+process.pid+' got signal: 15');
        process.exit(1);
      });
      fs.appendFileSync('runs', args.join(' ')+'\\n');
      fs.writeFileSync(path.join(dir,'ready'), 'clip-'+args[2]);
      require('node:http').createServer((_,res)=>res.end(JSON.stringify({open:true,client_connected:fs.existsSync('driver')}))).listen(${port},'127.0.0.1');
      setInterval(()=>{let next=path.join(dir,'next-scene');if(fs.existsSync(next))fs.renameSync(next,path.join(dir,'ready'))},15);
    `);
    async function waitForPhase(phase) {
      for (let i = 0; i < 100; i++) {
        const state = await manager.status();
        if (state.phase === phase) return state;
        await delay(25);
      }
      assert.fail('launcher did not reach ' + phase);
    }
    const ready = () => waitForPhase('ready');
    await assert.rejects(manager.command('start', first), /8089/);
    await new Promise(resolve => server.close(resolve));
    await assert.rejects(manager.command('start', { ...first, views: 3 }), /无效/);
    await assert.rejects(manager.command('start', { ...first, modelFps: '30' }), /无效/);
    await manager.command('start', first); await ready();
    await assert.rejects(manager.offer('clip-22222222', {}), /已切换/);
    const firstOffer = await manager.offer('clip-11111111', {});
    assert.equal(firstOffer.open, true);
    await writeFile(join(dir, 'driver'), '1');
    await assert.rejects(manager.command('start', { ...first, modelFps: 30 }), /正在驾驶/);
    await assert.rejects(manager.command('stop', {}), /正在驾驶/);
    await assert.rejects(manager.offer('clip-11111111', {}), /占用/);
    await rm(join(dir, 'driver'));
    await manager.command('start', second); await ready();
    await manager.command('start', second);
    assert.equal(await readFile(join(dir, 'runs'), 'utf8'), 'web 4 11111111 2 10\n');
    await manager.command('start', { ...second, modelFps: 30 }); await ready();
    assert.equal((await manager.status()).modelFps, 30);
    await manager.command('start', { ...second, modelFps: 10 }); await ready();
    assert.equal((await manager.status()).modelFps, 10);
    await manager.command('start', { ...second, views: 6, steps: 1 }); await ready();
    assert.equal((await manager.status()).views, 6);
    assert.equal(await readFile(join(dir, 'runs'), 'utf8'),
      'web 4 11111111 2 10\nweb 4 22222222 2 30\nweb 4 22222222 2 10\nweb 6 22222222 1 10\n');
    await manager.command('start', official); await ready();
    assert.equal((await manager.status()).modelFps, 30);
    assert.equal((await readFile(join(dir, 'runs'), 'utf8')).trim().split('\n').at(-1), 'web 6 33333333 1 30');
    await assert.rejects(manager.command('stop', { runId: firstOffer.runId, clip: 'clip-33333333' }), /仿真已切换/);
    const newOffer = await manager.offer('clip-33333333', {});
    await writeFile(join(dir, 'driver'), '1');
    const stopping = manager.command('stop', { runId: newOffer.runId, clip: 'clip-33333333' });
    await delay(250);
    const releasing = await manager.status();
    assert.equal(releasing.connected, true);
    assert.equal(releasing.phase, 'stopping');
    await rm(join(dir, 'driver'));
    await stopping;
    assert.equal((await manager.status()).phase, 'idle');

    await manager.command('start', official); await ready();
    process.kill(Number(await readFile(join(dir, 'worker-pid'), 'utf8')), 'SIGTERM');
    assert.equal((await waitForPhase('idle')).message, '');

    await writeFile(join(dir, 'fail'), '1');
    await manager.command('start', official);
    assert.match((await waitForPhase('failed')).message, /worker failed before ready/);
  } finally {
    manager.close(); server.close(); await rm(dir, { recursive: true, force: true });
  }
});

test('scene strip keeps its neighbors and moves one card across either end', async () => {
  const source = await readFile(join(__dirname, '../src/launcher.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  class Element {
    children = [];
    attributes = {};
    style = { setProperty() {} };
    setAttribute(name, value) { this.attributes[name] = value; }
    toggleAttribute(name, toggle) { if (toggle) this.setAttribute(name, ''); else delete this.attributes[name]; }
    append(...children) { this.children.push(...children); }
    animate() {}
  }
  const rail = new Element();
  let settle;
  Object.assign(rail, {
    clientWidth: 500,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ left: 0 }),
    addEventListener: (_, callback) => { rail.onScroll = callback; },
    scrollTo({ left }) { this.scrollLeft = left; this.onScroll(); },
    append(tile) {
      const position = this.children.length;
      tile.getBoundingClientRect = () => ({ left: 200 + position * 100 - this.scrollLeft, width: 100 });
      this.children.push(tile);
    },
  });
  const ids = new Map([['scenes', rail]]);
  const element = id => {
    if (!ids.has(id)) ids.set(id, new Element());
    return ids.get(id);
  };
  const scenes = ['A', 'B', 'C'].map(name => ({ id: name, name, clip: name, fps: 10 }));
  runInNewContext(outputText, {
    exports: {}, require: () => ({}), Image: Element,
    document: { getElementById: element, createElement: () => new Element(), querySelector: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {} }, location: { hash: '' },
    sessionStorage: { getItem: key => key === 'drive.scene' ? 'A' : null, setItem() {} },
    localStorage: { getItem: () => null }, matchMedia: () => ({ matches: false }), requestAnimationFrame() {},
    fetch: async path => ({ ok: true, json: async () => path.endsWith('/scenes') ? scenes : { phase: 'idle' } }),
    clearTimeout() {}, setTimeout: (fn, ms) => { if (ms === 100) settle = fn; },
  });
  await new Promise(setImmediate);
  const labels = () => rail.children.slice(rail.scrollLeft / 100 - 1, rail.scrollLeft / 100 + 2)
    .map(tile => tile.children[1].textContent);
  assert.deepEqual(labels(), ['C', 'A', 'B']);
  assert.equal(rail.children.filter(tile => tile.attributes['aria-current'] === 'true').length, 1);
  element('prev').onclick();
  assert.equal(rail.scrollLeft, 200);
  settle();
  assert.deepEqual(labels(), ['B', 'C', 'A']);
  element('next').onclick();
  assert.equal(rail.scrollLeft, 600);
  settle();
  assert.deepEqual(labels(), ['C', 'A', 'B']);
});
