// SPDX-License-Identifier: Apache-2.0
export type LaunchScene = { id: string; clip: string; name: string; views: number; official?: boolean };

export function openLoading(scene: LaunchScene | null, onBack: () => void) {
  const panel = document.createElement('dialog');
  panel.className = 'drive-loading';
  panel.setAttribute('aria-labelledby', 'loading-title');
  panel.innerHTML = `
    <div class="load-head"><strong><i aria-hidden="true"></i>FlashDreams</strong>
      <button class="load-back" autofocus>返回选景 <kbd>Esc / B</kbd></button></div>
    <div class="load-stage">
      <div class="load-title"><h2 id="loading-title"></h2></div>
      <div class="load-photos"></div>
    </div>
    <div class="load-foot">
      <div class="load-state"><i aria-hidden="true"></i><strong role="status"></strong></div>
      <p class="load-tip">左摇杆转向 · RT 加速 · LT 刹车</p>
    </div>`;
  const photos = panel.querySelector<HTMLElement>('.load-photos')!;
  const status = panel.querySelector<HTMLElement>('[role=status]')!;
  panel.querySelector('h2')!.textContent = scene?.name || '驾驶座舱';
  if (scene && /^[a-f0-9]{8}$/.test(scene.id)) {
    const token = document.getElementById('drive-export-token')?.getAttribute('content') || '';
    const cover = '/api/launcher/cover/' + scene.id + '?token=' + encodeURIComponent(token);
    const views = [['front', '正前方'], ['left', '左前方'], ['right', '右前方']];
    for (const [view, name] of views.slice(0, scene.views === 1 ? 1 : 3)) {
      const figure = document.createElement('figure'), image = new Image(), caption = document.createElement('figcaption');
      image.alt = ''; caption.textContent = name + (scene.official ? '' : '实拍');
      image.onerror = () => { figure.remove(); };
      image.src = cover + (view === 'front' ? '' : '&view=' + view);
      figure.append(image, caption); photos.append(figure);
    }
  }
  const back = panel.querySelector('button')!;
  back.onclick = onBack;
  panel.oncancel = event => { event.preventDefault(); onBack(); };
  document.body.append(panel);
  panel.showModal();
  return {
    update(message: string, failed = false) {
      if (status.textContent !== message) status.textContent = message;
      panel.dataset.failed = String(failed);
    },
    close() { panel.close(); panel.remove(); },
  };
}
