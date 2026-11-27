// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLauncher } from './launcher.mjs';

function listeningPid(port) {
  let output;
  try {
    output = execFileSync('ss', ['-Hltnp', `( sport = :${port} )`], { encoding: 'utf8', timeout: 1500 }).trim();
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!output || output.split('\n').some(line => !line.includes('pid='))) return;
  const pids = new Set([...output.matchAll(/\bpid=(\d+),/g)].map(match => Number(match[1])));
  if (pids.size === 1) return pids.values().next().value;
}

function ownsVite(pid, root) {
  const proc = `/proc/${pid}`;
  try {
    if (statSync(proc).uid !== process.getuid() || realpathSync(proc + '/cwd') !== root) return false;
    const [, script] = readFileSync(proc + '/cmdline', 'utf8').split('\0');
    return !!script && realpathSync(resolve(root, script)) === realpathSync(resolve(root, 'node_modules/vite/bin/vite.js'));
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return false;
    throw error;
  }
}

export async function reclaimDevPort(root, port, backend) {
  if (process.platform !== 'linux' || !Number.isInteger(port) || port <= 0) return;
  const pid = listeningPid(port);
  if (!pid || pid === process.pid) return;
  root = realpathSync(root);
  if (!ownsVite(pid, root)) return;

  const status = await createLauncher(root, { backend }).status();
  if (status.connected) throw Error('座舱正在驾驶，请结束当前仿真后再启动 Web。');
  if (status.phase === 'external' && !status.open) throw Error('模型正在启动或退出，请稍后再启动 Web。');
  if (listeningPid(port) !== pid || !ownsVite(pid, root)) return;

  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  const deadline = Date.now() + 8000;
  while (listeningPid(port) === pid) {
    if (Date.now() >= deadline) throw Error(`旧的 Web 进程未释放端口 ${port}（PID ${pid}）。`);
    await delay(100);
  }
  console.info(`已释放旧的 FlashDreams Web 端口 ${port}（PID ${pid}）。`);
}
