// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function fixture({ status = 200, gamepads = [], search = '' } = {}) {
  class Element {
    constructor() {
      this.style = {}; this.dataset = {}; this.attributes = {}; this.listeners = {};
      this.classList = { toggle() {}, add() {}, remove() {} };
      this.textContent = ''; this.value = ''; this.children = [];
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, handler) { this.listeners[name] = handler; }
    click() { this.listeners.click?.(); }
    focus() { document.activeElement = this; }
    toggleAttribute(name, enabled) { if (enabled) this.attributes[name] = ''; else delete this.attributes[name]; }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name]; }
    removeAttribute(name) { delete this.attributes[name]; }
    getContext() {
      this.draws ??= [];
      return { drawImage: (video, ...rect) => this.draws.push([video.frameNumber, ...rect]) };
    }
    play() { return Promise.resolve(); }
    showModal() { this.open = true; }
    close() { this.open = false; }
  }
  const elements = new Map();
  const html = fs.readFileSync(path.join(__dirname, '../cockpit.html'), 'utf8');
  const gearItems = [...html.matchAll(/<button[^>]+id="gear-([prnd])"[^>]+data-gear="([PRND])"/g)].map(match => {
    const element = new Element(); element.setAttribute('data-gear', match[2]);
    elements.set(`gear-${match[1]}`, element); return element;
  });
  const document = {
    hidden: false, hasFocus: () => true,
    documentElement: new Element(), listeners: {},
    createElement: () => new Element(),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    querySelectorAll: selector => selector === '.gear-item' ? gearItems : [],
    addEventListener(name, handler) { this.listeners[name] = handler; },
  };
  for (const [panel, ids] of [
    ['cockpit-actions', ['home-link', 'record-session-start', 'record-session-stop', 'settings-open-btn']],
    ['settings-modal-overlay', ['settings-close-btn', 'check-gamepad-vibrate']],
  ]) {
    document.getElementById(panel).querySelectorAll = () => ids.map(id => document.getElementById(id)).filter(control => !control.disabled && !control.hidden);
  }
  document.getElementById('record-session-stop').disabled = true;
  const messages = [], requests = [], peers = [], screens = [], navigations = [];
  const storage = new Map();
  class Peer {
    constructor() {
      this.iceGatheringState = 'new'; this.connectionState = 'new';
      this.listeners = {}; peers.push(this);
    }
    createDataChannel() {
      this.channel = { readyState: 'connecting', send: message => messages.push(JSON.parse(message)) };
      return this.channel;
    }
    addTransceiver() {}
    async createOffer() { return { type: 'offer', sdp: 'before-ice' }; }
    async setLocalDescription(offer) {
      this.localDescription = offer;
      setTimeout(() => {
        this.localDescription = { type: 'offer', sdp: 'with-ice-candidates' };
        this.iceGatheringState = 'complete';
        this.listeners.icegatheringstatechange?.();
      }, 0);
    }
    addEventListener(name, handler) { this.listeners[name] = handler; }
    removeEventListener(name) { delete this.listeners[name]; }
    async setRemoteDescription(answer) { this.remoteDescription = answer; }
    close() { this.channel.readyState = 'closed'; }
  }
  const window = { listeners: {}, location: { hash: '', search, assign: url => navigations.push(url) }, setInterval: () => 1,
    addEventListener(name, handler) { this.listeners[name] = handler; } };
  const source = fs.readFileSync(path.join(__dirname, '../src/components/CockpitApp.ts'), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, document, window, navigator: { getGamepads: () => gamepads },
    require(name) {
      if (name === '../gamepad') return { readGamepads: () => gamepads };
      assert.equal(name, '../loading');
      return { openLoading() {
        const screen = { closed: false, update(text) { this.text = text; }, close() { this.closed = true; } };
        screens.push(screen); return screen;
      } };
    },
    RTCPeerConnection: Peer, setTimeout, clearTimeout, clearInterval() {},
    URL, URLSearchParams, AbortSignal, console, performance,
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    fetch: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return { ok: status === 200, status, json: async () => ({ type: 'answer', sdp: 'answer', runId: 'managed-run' }), text: async () => 'backend unavailable' };
    },
  });
  const app = new exports.CockpitApp();
  const ready = async () => {
    for (let i = 0; i < 100 && !peers.at(-1).remoteDescription && !document.getElementById('connection-status').textContent.includes('连接失败'); i++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    return peers.at(-1);
  };
  const key = (name, pressed, shiftKey = false) => window.listeners[pressed ? 'keydown' : 'keyup']({ key: name, shiftKey, preventDefault() {}, target: null });
  const cards = () => document.getElementById('camera-list').children;
  const receive = (peer, data) => peer.channel.onmessage({ data: JSON.stringify(data) });
  return { app, document, window, messages, requests, peers, ready, key, cards, receive, gearItems, screens, navigations, storage };
}

test('ICE offer, camera selection, D steering, release, reverse and real telemetry', async () => {
  const f = fixture();
  try {
    const peer = await f.ready();
    assert.equal(f.requests[0].url, '/api/webrtc/offer');
    assert.equal(f.requests[0].body.sdp, 'with-ice-candidates');
    peer.channel.readyState = 'open'; peer.channel.onopen();
    assert.ok(!f.messages.some(message => message.type === 'select_camera'));
    f.key('d', true); f.key('w', true);
    assert.equal(f.messages.at(-1).action, 'state');
    assert.equal(f.messages.at(-1).steering, 1); // backend converts right to negative yaw
    assert.equal(f.messages.at(-1).throttle, 1);
    assert.equal(f.document.getElementById('speed-num').textContent, '—');
    f.key('d', false);
    assert.equal(f.messages.at(-1).steering, 0);
    const before = f.messages.length;
    peer.channel.onmessage({ data: JSON.stringify({ type: 'telemetry', speed_kmh: 12.4, steer: 1, throttle: 0 }) });
    assert.equal(f.document.getElementById('speed-num').textContent, '12');
    assert.equal(f.messages.length, before); // no command feedback from old telemetry
    f.app.setGear('R');
    assert.equal(f.messages.at(-1).reverse, true);
    f.window.listeners.blur();
    const neutral = f.messages.at(-2);
    assert.equal(neutral.throttle, 0); assert.equal(neutral.steering, 0);
    assert.equal(f.messages.at(-1).focused, false);
    assert.ok(!f.messages.some(message => message.type === 'keyboard')); // one authoritative control path
    peer.channel.onmessage({ data: JSON.stringify({ type: 'error', message: 'invalid control' }) });
    assert.match(f.document.getElementById('connection-status').textContent, /invalid control/);
    f.document.getElementById('setting-backend-url').value = 'http://another-host:8089/';
    f.document.getElementById('btn-reconnect-server').listeners.click();
    await f.ready();
    assert.equal(f.requests.at(-1).url, 'http://another-host:8089/api/webrtc/offer');
  } finally { f.app.destroy(); }
});

test('four previews and the main view paint on every decoded frame', async () => {
  const f = fixture();
  const video = f.document.getElementById('video');
  let id = 0;
  const frames = new Map();
  video.requestVideoFrameCallback = callback => {
    frames.set(++id, callback);
    return id;
  };
  video.cancelVideoFrameCallback = callbackId => frames.delete(callbackId);
  try {
    const peer = await f.ready();
    const names = ['front', 'right', 'rear', 'left'];
    video.videoWidth = 1664;
    video.videoHeight = 1176;
    video.readyState = 2;
    f.receive(peer, {
      type: 'telemetry', active_view: 'front', camera_names: names,
      camera_video_layout: {
        width: 832, height: 588, main: [0, 0, 832, 480],
        previews: Object.fromEntries(names.map((name, i) => [name, [i * 192, 480, 192, 108]])),
      },
    });
    const main = f.document.getElementById('video-main');
    const previews = f.cards().map(card => card.children[0].children[2]);
    for (const n of [1, 2]) {
      assert.equal(frames.size, 1);
      const [[callbackId, callback]] = frames;
      frames.delete(callbackId);
      video.frameNumber = n;
      callback();
      assert.deepEqual(main.draws.at(-1), [n, 0, 0, 1664, 960, 0, 0, 832, 480]);
      assert.equal(main.hidden, false);
      previews.forEach((canvas, i) => {
        assert.deepEqual(canvas.draws.at(-1), [n, i * 384, 960, 384, 216, 0, 0, 192, 108]);
        assert.equal(canvas.hidden, false);
      });
    }
    f.document.getElementById('btn-reconnect-server').listeners.click();
    assert.equal(frames.size, 0);
    assert.equal(main.hidden, true);
    await f.ready();
  } finally { f.app.destroy(); }
});

test('View opens the end dialog, B cancels, and A releases the cockpit and immediately returns home', async () => {
  const pad = { connected: true, axes: [0, 0], buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })) };
  const f = fixture({ search: '?clip=clip-two', gamepads: [pad] });
  try {
    const peer = await f.ready();
    peer.channel.readyState = 'open'; peer.channel.onopen();
    peer.ontrack({ streams: [{}] }); f.document.getElementById('video').onloadeddata();
    f.receive(peer, { type: 'telemetry', scene_clip: 'clip-two' });
    const end = f.document.getElementById('end-simulation');
    const dialog = f.document.getElementById('end-dialog');
    const press = index => {
      pad.buttons[index].pressed = true;
      f.app.updateControls();
      pad.buttons[index].pressed = false;
      f.app.updateControls();
    };
    assert.equal(end.hidden, false);
    press(8);
    assert.equal(dialog.open, true);
    press(1);
    assert.equal(dialog.open, false);
    assert.equal(peer.channel.readyState, 'open');
    f.key('w', true);
    end.listeners.click();
    assert.equal(dialog.open, true);
    press(0);
    assert.equal(peer.channel.readyState, 'closed');
    assert.equal(f.messages.at(-2).throttle, 0);
    assert.deepEqual(JSON.parse(f.storage.get('drive.end')), { runId: 'managed-run', clip: 'clip-two' });
    assert.deepEqual(f.navigations, ['/']);
  } finally { f.app.destroy(); }
});

test('Menu lets the D-pad activate toolbar icons without driving or shifting', async () => {
  const pad = { connected: true, axes: [0, 0], buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })) };
  const f = fixture({ gamepads: [pad] });
  const element = id => f.document.getElementById(id);
  const press = index => {
    pad.buttons[index].pressed = true;
    f.app.updateControls();
    pad.buttons[index].pressed = false;
    f.app.updateControls();
  };
  try {
    const peer = await f.ready();
    peer.channel.readyState = 'open'; peer.channel.onopen();
    press(9);
    assert.equal(f.document.activeElement, element('home-link'));
    assert.equal(element('toolbar-toggle').getAttribute('aria-pressed'), 'true');
    f.messages.length = 0;
    press(15);
    assert.equal(f.document.activeElement, element('record-session-start'));
    press(0);
    assert.deepEqual(f.messages, [{ type: 'recording', action: 'start' }]);
    press(15);
    assert.equal(f.document.activeElement, element('settings-open-btn'));
    press(0);
    assert.equal(f.document.activeElement, element('settings-close-btn'));
    press(1);
    assert.equal(f.document.activeElement, element('settings-open-btn'));
    press(1);
    assert.equal(element('toolbar-toggle').getAttribute('aria-pressed'), 'false');
    assert.equal(f.messages.at(-1).gear, 'D');
    assert.equal(f.messages.at(-1).brake, 0);
  } finally { f.app.destroy(); }
});

for (const videoFirst of [false, true]) test('managed loading screen waits for video and matching telemetry, videoFirst=' + videoFirst, async () => {
  const f = fixture({ search: '?clip=clip-two' });
  try {
    const peer = await f.ready();
    assert.equal(f.requests[0].url, '/api/launcher/offer?clip=clip-two');
    peer.channel.readyState = 'open'; peer.channel.onopen();
    const video = f.document.getElementById('video');
    peer.ontrack({ streams: [{}] });
    if (videoFirst) video.onloadeddata();
    f.receive(peer, { type: 'telemetry', scene_clip: 'clip-one' });
    f.key('d', true);
    assert.equal(f.messages.length, 0);
    assert.equal(f.screens[0].closed, false);
    assert.equal(video.style.visibility, 'hidden');
    f.receive(peer, { type: 'telemetry', scene_clip: 'clip-two' });
    if (!videoFirst) {
      f.key('w', true);
      assert.equal(f.messages.length, 0);
      assert.equal(f.screens[0].closed, false);
      video.onloadeddata();
    }
    assert.equal(f.screens[0].closed, true);
    f.key('w', true);
    assert.equal(f.messages.at(-1).throttle, 1);
    assert.equal(f.document.getElementById('video').style.visibility, '');
  } finally { f.app.destroy(); }
});

test('HTTP failure is visible instead of pretending the simulation works', async () => {
  const f = fixture({ status: 502 });
  try {
    await f.ready();
    assert.match(f.document.getElementById('connection-status').textContent, /连接失败.*502/);
    assert.equal(f.document.getElementById('speed-num').textContent, '—');
  } finally { f.app.destroy(); }
});

test('recording commands wait for backend acknowledgement and expose the finalized archive', async () => {
  const f = fixture();
  try {
    const peer = await f.ready(); peer.channel.readyState = 'open'; peer.channel.onopen();
    f.document.getElementById('record-session-start').listeners.click();
    assert.deepEqual(f.messages.at(-1), { type: 'recording', action: 'start' });
    peer.channel.onmessage({ data: JSON.stringify({ type: 'recording', state: 'recording', id: 'drive-test', frames: 12 }) });
    assert.equal(f.document.getElementById('record-session-start').disabled, true);
    assert.match(f.document.getElementById('record-session-status').textContent, /12 帧/);
    f.document.getElementById('record-session-stop').listeners.click();
    assert.deepEqual(f.messages.at(-1), { type: 'recording', action: 'stop' });
    peer.channel.onmessage({ data: JSON.stringify({ type: 'recording', state: 'ready', id: 'drive-test', frames: 12 }) });
    const link = f.document.getElementById('record-session-download');
    assert.equal(link.hidden, false);
    assert.match(link.href, /^\/api\/drive-exports\/drive-test.zip\?token=/);
  } finally { f.app.destroy(); }
});


test('all four gear buttons and Shift shortcuts', async () => {
  const f = fixture();
  try {
    const peer = await f.ready(); peer.channel.readyState = 'open'; peer.channel.onopen();
    assert.equal(f.gearItems.length, 4);
    for (const item of f.gearItems) {
      item.listeners.click();
      const gear = item.getAttribute('data-gear');
      assert.equal(f.messages.at(-1).gear, gear);
      assert.equal(f.messages.at(-1).brake, gear === 'P' ? 1 : 0);
      peer.channel.onmessage({ data: JSON.stringify({ type: 'telemetry', speed_kmh: 0, gear }) });
      assert.equal(f.app.telemetry.gear, gear);
    }
    for (const gear of ['N', 'R', 'D', 'P']) {
      f.key(gear.toLowerCase(), true, true);
      assert.equal(f.messages.at(-1).gear, gear);
    }
  } finally { f.app.destroy(); }
});

test('a gamepad poll sends gear and current axes together and cycles only enabled cameras', async () => {
  const pad = { connected: true, axes: [0], buttons: Array.from({ length: 16 }, () => ({ value: 0, pressed: false })) };
  const f = fixture({ gamepads: [pad] });
  try {
    const peer = await f.ready();
    peer.channel.readyState = 'open'; peer.channel.onopen();
    const cameras = ['camera_front_wide_120fov', 'camera_cross_right_120fov', 'camera_rear_tele_30fov', 'camera_cross_left_120fov'];
    f.receive(peer, { type: 'telemetry', camera_names: cameras, active_view: cameras[0] });
    f.messages.length = 0;
    pad.buttons[2].pressed = true; // X: D to N
    pad.buttons[4].pressed = true; // LB: front to left
    pad.axes[0] = -1;
    f.app.updateControls();
    f.app.updateControls(); // Held buttons do not repeat.
    assert.deepEqual(f.messages.map(m => m.type), ['select_camera', 'game_wheel']);
    assert.equal(f.messages[0].camera, cameras[3]);
    assert.equal(f.messages[1].gear, 'N');
    assert.equal(f.messages[1].steering, -1);
    pad.buttons[13].pressed = true; // D-pad down selects R.
    pad.buttons[7].value = 1;
    pad.axes[0] = 1;
    f.app.updateControls();
    assert.equal(f.messages.length, 3);
    assert.equal(f.messages[2].gear, 'R');
    assert.equal(f.messages[2].throttle, 1);
    assert.equal(f.messages[2].steering, 1);
  } finally { f.app.destroy(); }
});

test('camera cards and selection follow backend count, order and reconnects', async () => {
  const f = fixture();
  try {
    const peer = await f.ready();
    peer.channel.readyState = 'open'; peer.channel.onopen();
    assert.equal(f.cards().length, 0);
    f.app.cycleCamera(1);
    assert.ok(!f.messages.some(message => message.type === 'select_camera'));

    const names = ['camera_cross_left_120fov', 'camera_front_wide_120fov',
      'camera_rear_tele_30fov', 'camera_cross_right_120fov', 'camera_rear_right_70fov',
      'camera_rear_left_70fov', 'custom_camera'];
    for (const count of [1, 4, 5, 6, 7]) {
      f.receive(peer, { type: 'telemetry', active_view: names[Math.min(count - 1, 1)], camera_names: names.slice(0, count) });
      assert.equal(f.document.getElementById('camera-count').textContent, `${count} 个视角`);
      assert.deepEqual(f.cards().map(card => card.dataset.camera), names.slice(0, count));
    }
    assert.equal(f.cards()[1].getAttribute('aria-pressed'), 'true');
    assert.equal(f.cards()[6].getAttribute('aria-label'), '切换到custom_camera');
    const image = 'data:image/jpeg;base64,AA==';
    f.receive(peer, { type: 'camera_preview', camera: names[6], image });
    f.receive(peer, { type: 'camera_preview', camera: 'disabled_camera', image });
    assert.equal(f.cards().length, 7);
    assert.equal(f.cards()[6].children[0].children[0].src, image);
    assert.equal(f.cards()[6].children[0].children[1].hidden, true);
    f.cards()[6].listeners.click();
    assert.deepEqual(f.messages.at(-1), { type: 'select_camera', camera: names[6], view_index: 6 });
    f.app.cycleCamera(1);
    assert.deepEqual(f.messages.at(-1), { type: 'select_camera', camera: names[0], view_index: 0 });
    f.app.cycleCamera(-1);
    assert.equal(f.messages.at(-1).camera, names[6]);
    f.receive(peer, { type: 'telemetry', active_view: names[1], camera_names: [names[1]] });
    assert.equal(f.cards().length, 1);
    assert.equal(f.cards()[0].dataset.camera, names[1]);
    const messageCount = f.messages.length;
    f.app.cycleCamera(1);
    assert.equal(f.messages.length, messageCount);

    f.document.getElementById('btn-reconnect-server').listeners.click();
    const nextPeer = await f.ready();
    assert.equal(f.cards().length, 0);
    f.receive(peer, { type: 'camera_preview', camera: names[6], image });
    assert.equal(f.cards().length, 0);
    // A running backend predating camera_names still sends ordered previews.
    f.receive(nextPeer, { type: 'telemetry', active_view: names[2] });
    for (const name of [names[2], names[0], names[2]]) {
      f.receive(nextPeer, { type: 'camera_preview', camera: name, image });
    }
    assert.deepEqual(f.cards().map(card => card.dataset.camera), [names[2], names[0]]);
    assert.equal(f.document.getElementById('camera-count').textContent, '2 个视角');
    assert.equal(f.cards()[0].getAttribute('aria-pressed'), 'true');
  } finally { f.app.destroy(); }
});
