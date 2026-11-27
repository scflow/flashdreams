// SPDX-License-Identifier: Apache-2.0
import { openLoading } from './loading';
import { readGamepads } from './gamepad';

type Scene = { id: string; clip: string; name: string; fps: number; openingFrames: number; official?: boolean };
type Run = { phase: 'idle' | 'failed' | 'loading' | 'ready' | 'external' | 'stopping'; scene?: string; views?: number; steps?: number; modelFps?: number; connected?: boolean; open?: boolean; message?: string };
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const token = document.querySelector<HTMLMetaElement>('#drive-export-token')?.content ?? '';
const rail = $('scenes'), dialog = $<HTMLDialogElement>('launch-options'), start = $<HTMLButtonElement>('start');
const notice = $('notice');
const gamepadKeys = Array.from(document.querySelectorAll<HTMLElement>('[data-pad-button]'), key => ({
  key, button: Number(key.dataset.padButton),
}));
let scenes: Scene[] = [], selected = -1;
const tiles: HTMLButtonElement[] = [];
let middle = 0;
let scrollTarget: number | undefined;
let scrollSettled: ReturnType<typeof setTimeout>;
const endIntent = sessionStorage.getItem('drive.end');
let run: Run = { phase: endIntent ? 'stopping' : 'idle' };
let pending = false, posting = false;
let loadingScreen: ReturnType<typeof openLoading> | null = null;
let revision = 0;
let views = Number(localStorage.getItem('drive.views')) || 4;
let steps = Number(localStorage.getItem('drive.steps')) || 4;
if (![1, 4, 6].includes(views)) views = 4;
if (![1, 2, 4].includes(steps)) steps = 4;
let modelFps = Number(localStorage.getItem('drive.modelFps'));
if (![10, 30].includes(modelFps)) modelFps = 0;
let draft = { views, steps, modelFps };
let problem = '';
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const cover = (scene: Scene) => '/api/launcher/cover/' + scene.id + '?token=' + encodeURIComponent(token);

async function api<T>(path: string, data?: object): Promise<T> {
  const res = await fetch('/api/launcher/' + path, {
    method: data ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, ...(data ? { 'Content-Type': 'application/json' } : {}) },
    body: data ? JSON.stringify(data) : undefined,
    keepalive: path === 'stop',
    cache: 'no-store',
  });
  const value = await res.json();
  if (!res.ok) throw Error(value.error || '首页服务暂不可用');
  return value as T;
}

function matchesRun(scene: Scene | undefined) {
  return !!scene && run.scene === scene.id && run.views === views && run.steps === steps
    && run.modelFps === (modelFps || scene.fps);
}

function renderState() {
  const scene = scenes[selected];
  const matches = matchesRun(scene);
  const loading = run.phase === 'loading';
  const busy = posting || pending || (loading && !matches) || run.phase === 'stopping';
  start.disabled = !scene || busy || !!run.connected || run.phase === 'external';
  start.setAttribute('aria-busy', String(busy));
  $('start-label').textContent = run.phase === 'stopping' ? '结束中' : busy ? '准备中' : matches && loading ? '查看启动进度' : matches && run.phase === 'ready' ? '进入座舱' : '启动仿真';
  $('stop').hidden = !['ready','loading','stopping'].includes(run.phase);
  $<HTMLButtonElement>('stop').disabled = posting || !!run.connected || run.phase === 'stopping';
  let message = problem;
  if (!message) {
    if (run.phase === 'stopping') message = '正在结束仿真…';
    else if (run.connected) message = '座舱正在驾驶，请在座舱返回选景后再切换。';
    else if (run.phase === 'external') message = '8089 已有手动启动的服务。释放端口后即可从首页启动。';
    else if (loading || pending) message = '正在准备场景，等待模型首帧…';
    else if (run.phase === 'failed') message = run.message || '仿真启动失败';
    else if (run.phase === 'ready' && !matches) message = '后台运行中 · ' + (scenes.find(item => item.id === run.scene)?.name || run.scene);
  }
  $('notice-message').textContent = message;
  $('external-cockpit').hidden = run.phase !== 'external' || !run.open || !!run.connected;
  notice.hidden = !message;
}

function tileCenter(tile: HTMLButtonElement) {
  const { left, width } = tile.getBoundingClientRect();
  return rail.scrollLeft + left + width / 2 - rail.getBoundingClientRect().left - rail.clientWidth / 2;
}

function centerScene(behavior: ScrollBehavior, tile = tiles[middle + selected]) {
  if (!tile || selected < 0) return;
  scrollTarget = tileCenter(tile);
  rail.scrollTo({ left: scrollTarget, behavior });
}

function rebaseRail() {
  scrollTarget = undefined;
  if (!middle) return;
  const first = tileCenter(tiles[middle]);
  const cycle = first - tileCenter(tiles[0]);
  if (cycle <= 0) return;
  const boundary = first - cycle / scenes.length / 2;
  const copies = Math.floor((rail.scrollLeft - boundary) / cycle);
  // The repeated cards look identical across this jump.
  if (copies) rail.scrollTo({ left: rail.scrollLeft - copies * cycle, behavior: 'instant' });
}

rail.addEventListener('scroll', () => {
  clearTimeout(scrollSettled);
  scrollSettled = setTimeout(rebaseRail, 100);
}, { passive: true });

function select(index: number, direction = 1, clicked?: HTMLButtonElement) {
  if (!scenes.length || pending || posting) return;
  const count = scenes.length;
  const next = (index + count) % count;
  const behavior = reduced.matches || selected < 0 ? 'instant' : 'smooth';
  let tile = clicked ?? tiles[middle + next];
  if (!clicked && middle && selected >= 0) {
    const from = scrollTarget ?? rail.scrollLeft;
    for (const copy of [tiles[next], tiles[2 * middle + next]]) {
      if (Math.abs(tileCenter(copy) - from) < Math.abs(tileCenter(tile) - from)) tile = copy;
    }
  }
  if (next === selected) {
    if (clicked) centerScene(behavior, clicked);
    return;
  }
  selected = next;
  const scene = scenes[next];
  sessionStorage.setItem('drive.scene', scene.id);
  $('title').textContent = scene.name;
  const stage = $('backdrop'), photo = new Image();
  photo.alt = ''; photo.className = 'hero-photo'; photo.fetchPriority = 'high';
  photo.style.setProperty('--drift', direction * 16 + 'px');
  photo.onload = () => {
    if (selected !== next) return;
    const previous = stage.lastElementChild;
    stage.replaceChildren(...(previous ? [previous, photo] : [photo]));
    if (previous) {
      if (reduced.matches) previous.remove();
      else photo.addEventListener('animationend', () => previous.remove(), { once: true });
    }
  };
  photo.onerror = () => { if (selected === next) stage.replaceChildren(); };
  photo.src = cover(scene);
  if (!reduced.matches) $('title').animate([
    { opacity: .45, translate: direction * 18 + 'px' }, { opacity: 1, translate: '0px' },
  ], { duration: 280, easing: 'cubic-bezier(.2,.75,.3,1)' });
  tiles.forEach((button, i) => {
    const active = i % count === next;
    button.toggleAttribute('data-selected', active);
    if (i >= middle && i < middle + count) button.setAttribute('aria-current', String(active));
  });
  centerScene(behavior, tile);
  problem = '';
  renderState();
}

function drawOptions() {
  for (const group of dialog.querySelectorAll<HTMLElement>('[data-field]')) {
    const picked = draft[group.dataset.field as keyof typeof draft];
    for (const button of group.querySelectorAll('button')) button.setAttribute('aria-pressed', String(Number(button.dataset.value) === picked));
  }
  $('view-help').textContent = draft.views === 1 ? '仅正前方广角' : draft.views === 4 ? '前、右、后、左' : '前、右前、右后、正后、左后、左前';
  $('mode-help').textContent = ({1:'单步降噪，优先响应。', 2:'两步降噪，兼顾响应与细节。', 4:'四步降噪，优先画面细节。'})[draft.steps] ?? '';
  const scene = scenes[selected], playback = scene?.fps ?? 10;
  $('fps-help').textContent = `模型 ${draft.modelFps || playback} FPS，WSM ${playback} Hz，座舱播放 ${playback} FPS`
    + (scene?.openingFrames === 5 ? '，每路用五帧实拍起步。' : '。');
}
function options() {
  if (dialog.open) return;
  draft = { views, steps, modelFps };
  dialog.showModal(); drawOptions();
  dialog.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
}
$('config').onclick = options;
dialog.onclick = event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-value]');
  if (!button) return;
  const field = button.closest('fieldset')?.dataset.field;
  if (field && Object.hasOwn(draft, field)) draft[field as keyof typeof draft] = Number(button.dataset.value);
  drawOptions();
};
$('apply').onclick = () => {
  ({ views, steps, modelFps } = draft);
  localStorage.setItem('drive.views', String(views)); localStorage.setItem('drive.steps', String(steps));
  localStorage.setItem('drive.modelFps', String(modelFps));
  pending = false; dialog.close(); renderState();
};
function leaveLoading() {
  pending = false;
  loadingScreen?.close(); loadingScreen = null;
  renderState();
}
function showLaunchStatus() {
  if (!loadingScreen || !pending) return;
  const scene = scenes[selected];
  if (matchesRun(scene) && !run.connected) {
    if (run.phase === 'ready') {
      pending = false;
      loadingScreen.update('正在连接驾驶座舱…');
      location.assign('/cockpit.html?clip=' + encodeURIComponent(scene.clip) + location.hash);
      return;
    }
    if (run.phase === 'loading') {
      loadingScreen.update(run.open ? '正在等待所选场景的首帧…' : '正在启动仿真服务…');
      return;
    }
  }
  pending = false;
  problem = run.message || (run.connected ? '座舱已被占用，请返回选景。' : '本次启动已结束或场景已变更，请返回选景。');
  loadingScreen.update(problem, true);
}
async function launch() {
  if (start.disabled || loadingScreen) return;
  const scene = scenes[selected];
  const details = { ...scene, views };
  sessionStorage.setItem('drive.loading', JSON.stringify(details));
  loadingScreen = openLoading(details, leaveLoading);
  loadingScreen.update('正在提交启动配置…');
  pending = true; revision++; posting = true; problem = ''; renderState();
  try {
    run = await api<Run>('start', { id: scene.id, views, steps, modelFps: modelFps || scene.fps });
    showLaunchStatus();
  } catch (e) { problem = (e as Error).message; pending = false; loadingScreen?.update(problem, true); }
  finally { posting = false; renderState(); }
}
start.onclick = launch;
async function stopSimulation(target: object) {
  if (posting) return;
  const previous = run;
  run = { ...run, phase: 'stopping' };
  revision++; posting = true; pending = false; problem = ''; renderState();
  try {
    run = await api<Run>('stop', target);
    problem = 'GPU 已释放';
  } catch (e) {
    run = previous;
    problem = '结束仿真失败。' + (e as Error).message;
  }
  finally { posting = false; renderState(); }
}
$('stop').onclick = () => {
  if (!['ready','loading'].includes(run.phase)) return;
  dialog.close();
  void stopSimulation({});
};
$('prev').onclick = () => select(selected - 1, -1);
$('next').onclick = () => select(selected + 1);

function dialogMove(dx: number, dy: number) {
  const groups: HTMLElement[][] = [...dialog.querySelectorAll('fieldset')].map(group => [...group.querySelectorAll('button')]);
  groups.push([$('apply')]);
  if (!$('stop').hidden && !$<HTMLButtonElement>('stop').disabled) groups.push([$('stop')]);
  const row = groups.findIndex(group => group.includes(document.activeElement as HTMLElement));
  const dest = groups[Math.min(groups.length - 1, Math.max(0, row + dy))];
  const col = row < 0 ? 0 : groups[row].indexOf(document.activeElement as HTMLElement);
  dest[Math.max(0, Math.min(dest.length - 1, col + dx))].focus();
}
window.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (loadingScreen) return;
  if (dialog.open) {
    const dirs: Record<string, [number, number]> = { ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,-1], ArrowDown: [0,1] };
    if (dirs[event.key]) { event.preventDefault(); dialogMove(...dirs[event.key]); }
    return;
  }
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault(); const dir = event.key === 'ArrowLeft' ? -1 : 1; select(selected + dir, dir);
  } else if (event.key.toLowerCase() === 'x') { event.preventDefault(); options(); }
  else if (event.key === 'Enter' && !(event.target as HTMLElement).closest('button,a')) { event.preventDefault(); void launch(); }
});

let held = new Set<string>(), previousPad: string | undefined;
function pollPad() {
  const pad = readGamepads().find(pad => pad?.connected);
  const axes = pad?.axes ?? [], buttons = pad?.buttons ?? [];
  for (const { key, button } of gamepadKeys) key.toggleAttribute('data-pressed', Boolean(buttons[button]?.pressed));
  const down = new Set<string>();
  const check = (name: string, pressed: boolean) => { if (pressed) down.add(name); };
  check('left', !!(buttons[14]?.pressed || buttons[4]?.pressed || axes[0] < -.55));
  check('right', !!(buttons[15]?.pressed || buttons[5]?.pressed || axes[0] > .55));
  check('up', !!(buttons[12]?.pressed || axes[1] < -.55));
  check('down', !!(buttons[13]?.pressed || axes[1] > .55));
  check('ok', !!buttons[0]?.pressed); check('back', !!buttons[1]?.pressed); check('settings', !!buttons[2]?.pressed);
  if (pad && pad.id === previousPad && document.hasFocus() && !document.hidden) {
    for (const key of down) {
      if (held.has(key)) continue;
      if (loadingScreen) {
        if (key === 'back') leaveLoading();
      } else if (dialog.open) {
        if (key === 'back') dialog.close();
        else if (key === 'ok') (document.activeElement as HTMLElement)?.click();
        else if (['left','right','up','down'].includes(key)) dialogMove(Number(key === 'right')-Number(key === 'left'), Number(key === 'down')-Number(key === 'up'));
      } else if (key === 'settings') options();
      else if (key === 'ok') void launch();
      else if (key === 'left' || key === 'right') { const dir = key === 'left' ? -1 : 1; select(selected + dir, dir); }
    }
  }
  if (previousPad !== pad?.id) document.documentElement.toggleAttribute('data-gamepad', !!pad);
  previousPad = pad?.id; held = down; requestAnimationFrame(pollPad);
}

async function refresh() {
  if (!posting) {
    const observed = revision;
    try {
      const latest = await api<Run>('status');
      if (!posting && observed === revision) {
        run = latest;
        showLaunchStatus();
      }
    } catch (e) {
      if (!posting && observed === revision) {
        problem = (e as Error).message;
        if (pending) loadingScreen?.update('暂时无法读取启动状态，正在重试…');
      }
    }
    renderState();
  }
  setTimeout(refresh, pending ? 650 : 1800);
}
window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });
window.addEventListener('resize', () => centerScene('instant'));
async function init() {
  ($('external-cockpit') as HTMLAnchorElement).href = '/cockpit.html' + location.hash;
  renderState();
  try {
    scenes = await api<Scene[]>('scenes');
    if (!scenes.length) throw Error('当前数据包没有可选场景');
    middle = scenes.length > 1 ? scenes.length : 0;
    const copies = middle ? [...scenes, ...scenes, ...scenes] : scenes;
    for (const [position, scene] of copies.entries()) {
      const i = position % scenes.length;
      const button = document.createElement('button'), picture = document.createElement('span');
      const img = document.createElement('img'), label = document.createElement('span');
      button.className = 'tile'; button.type = 'button'; img.src = cover(scene); img.alt = ''; img.draggable = false;
      picture.className = 'tile-picture'; picture.append(img);
      label.className = 'tile-name'; label.textContent = scene.name;
      if (position < middle || position >= middle + scenes.length) {
        button.tabIndex = -1;
        button.setAttribute('aria-hidden', 'true');
        button.onmousedown = event => event.preventDefault();
      }
      button.append(picture, label);
      button.onclick = () => select(i, tileCenter(button) < rail.scrollLeft ? -1 : 1, button);
      tiles.push(button);
      rail.append(button);
    }
    const id = sessionStorage.getItem('drive.scene') || '9e544e3a';
    select(Math.max(0, scenes.findIndex(s => s.id === id)));
  } catch (e) { problem = (e as Error).message; renderState(); }
  if (endIntent) {
    sessionStorage.removeItem('drive.end');
    try {
      void stopSimulation(JSON.parse(endIntent));
    } catch {
      problem = '结束仿真请求无效，请在启动配置里重试。';
      renderState();
    }
  }
  void refresh();
  requestAnimationFrame(pollPad);
}
void init();
