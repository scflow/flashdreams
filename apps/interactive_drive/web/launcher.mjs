// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const names = {
  '3c5576df': '林荫道跟车', b44425d3: '路口骑行者', '9e544e3a': '夜间混行',
  '2749490a': '高架下跟车', '6e966c60': '湿路街景', '4065b338': '天桥前车流',
  e7ba19be: '路牌下的街口', '064007d9': '沿街停车', '2e823c5c': '三环线入口', '76b5adc9': '斜拉桥货车',
};

export function createLauncher(repo, options = {}) {
  const pack = options.pack || join(repo, 'artifacts/dfe2e-wsm-windows-20261126-timed');
  const script = options.script || join(repo, 'apps/interactive_drive/web/run-dongfeng.sh');
  const backend = options.backend || 'http://127.0.0.1:8089';
  let current = null;
  let changing = false;
  let closed = false;
  let failure = '';

  async function scenes() {
    const index = JSON.parse(await readFile(join(pack, 'index.json'), 'utf8'));
    const official = JSON.parse(await readFile(join(pack, 'official-scenes.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '[]';
    }));
    return [...index, ...official.map(scene => ({ ...scene, official: true }))].map(({ source, clip_id, name, official, fps = 10, opening_frames: openingFrames = 1 }) => {
      if (!/^[a-f0-9]{8}$/.test(source) || !/^[\w-]+$/.test(clip_id) || ![10, 30].includes(fps) || ![1, 5].includes(openingFrames)) throw Error('场景索引无效');
      return { id: source, clip: clip_id, name: name || names[source] || source, official, fps, openingFrames };
    });
  }

  async function health() {
    try {
      const res = await fetch(backend + '/healthz', { signal: AbortSignal.timeout(1200) });
      return res.ok ? await res.json() : {};
    } catch (error) {
      return error.cause?.code === 'ECONNREFUSED' ? null : {};
    }
  }

  async function status() {
    const s = current;
    const h = await health();
    if (s !== current) return status();
    const connected = !!h?.client_connected || ['new', 'connecting', 'connected'].includes(h?.peer_state);
    if (!s) return { phase: h ? 'external' : failure ? 'failed' : 'idle', connected, open: !!h?.open, message: failure };
    const seen = await readFile(join(s.dir, 'ready'), 'utf8').catch(() => '');
    return { phase: s.ending || s.stopping ? 'stopping' : seen === s.scene.clip && h?.open ? 'ready' : 'loading',
      scene: s.scene.id, views: s.views, steps: s.steps, modelFps: s.modelFps, connected, open: !!h?.open };
  }

  async function stop(s) {
    if (!s) return;
    s.stopping = true;
    s.proc.kill('SIGTERM'); // Direct child execs torchrun, which shuts down its worker ranks.
    const deadline = Date.now() + 30000;
    while (current === s && Date.now() < deadline) await delay(100);
    if (current === s) throw Error('三卡后端仍在退出，请稍后重试');
  }

  async function launch(scene, views, steps, modelFps) {
    const dir = await mkdtemp(join(tmpdir(), 'flashdreams-drive-'));
    if (closed) { await rm(dir, { recursive: true }); throw Error('首页服务已关闭'); }
    const proc = spawn('bash', [script, 'web', String(views), scene.id, String(steps), String(modelFps)], {
      cwd: repo, env: { ...process.env, FLASHDREAMS_LAUNCH_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const s = { proc, dir, scene, views, steps, modelFps, runId: randomUUID(), stopping: false };
    current = s;
    failure = '';
    let output = '';
    const capture = data => { output = (output + data).slice(-4096); };
    proc.stdout.on('data', capture);
    proc.stderr.on('data', capture);
    proc.on('error', e => capture(e.message));
    proc.once('close', (code, signal) => {
      if (current === s) {
        current = null;
        const lines = output.trim().split('\n');
        // Torchrun handles SIGTERM itself and reports it as exit code 1.
        const terminated = signal === 'SIGTERM' || (code === 1 && lines.includes(
          `torch.distributed.elastic.multiprocessing.api.SignalException: Process ${proc.pid} got signal: 15`,
        ));
        if (!s.stopping && !terminated) failure = '仿真进程退出（' + code + '） ' + lines.slice(-3).join(' ').slice(-420);
      }
      void rm(dir, { recursive: true, force: true }).catch(() => {});
    });
  }

  async function command(action, body) {
    if (changing || closed) throw Error('启动配置正在变更，请稍后重试');
    changing = true;
    const s = current;
    try {
      let state = await status();
      if (state.phase === 'external') throw Error('8089 已被已有服务占用，请先从原终端释放端口');
      if (action === 'stop' && body.runId !== undefined) {
        if (!s) return;
        if (s.runId !== body.runId || s.scene.clip !== body.clip) throw Error('仿真已切换，请返回选景');
        s.ending = true;
        // The cockpit closes its peer first. Allow the backend time to observe the disconnect.
        const deadline = Date.now() + 12000;
        while (state.connected && current === s && Date.now() < deadline) {
          await delay(200);
          state = await status();
        }
        if (current !== s) return;
      }
      if (state.connected) throw Error('座舱正在驾驶，请先返回首页');
      if (action === 'stop') { await stop(s); failure = ''; return; }
      const { id, views, steps } = body;
      const scene = (await scenes()).find(item => item.id === id);
      const { modelFps = scene?.fps } = body;
      if (!scene || ![1, 4, 6].includes(views) || ![1, 2, 4].includes(steps) || ![10, 30].includes(modelFps)) throw Error('场景或配置无效');
      const sameRuntime = s && s.views === views && s.steps === steps && s.modelFps === modelFps
        && s.scene.fps === scene.fps && s.scene.openingFrames === scene.openingFrames;
      if (sameRuntime && !s.stopping && s.scene.id === id) return;
      if (s && state.phase !== 'ready') throw Error('请等待当前启动完成，或先结束仿真');
      if (sameRuntime) {
        await writeFile(join(s.dir, 'next.tmp'), scene.clip);
        await rename(join(s.dir, 'next.tmp'), join(s.dir, 'next-scene'));
        s.scene = scene;
      } else {
        await stop(s);
        if (await health()) throw Error('8089 尚未释放，请稍后重试');
        await launch(scene, views, steps, modelFps);
      }
    } finally {
      if (s) s.ending = false;
      changing = false;
    }
  }
  async function offer(clip, description) {
    if (changing || closed) throw Error('座舱正在连接或切换，请重试');
    changing = true;
    try {
      const s = await status();
      if (s.phase !== 'ready' || s.connected || current?.scene.clip !== clip) throw Error('所选场景已切换或座舱已被占用，请返回选景');
      const res = await fetch(backend + '/api/webrtc/offer', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(description), signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw Error('后端握手失败（HTTP ' + res.status + '）');
      return { ...await res.json(), runId: current?.runId };
    } finally { changing = false; }
  }
  return { scenes, status, command, offer, pack, close() { closed = true; if (current) { current.stopping = true; current.proc.kill('SIGTERM'); } } };
}
