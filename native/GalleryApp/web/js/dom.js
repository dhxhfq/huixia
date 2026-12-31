// 安全 DOM 构建器：文本一律走 textContent，杜绝把用户输入或文件名拼进 innerHTML 引发 XSS。
export function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'dataset') {
        for (const [dk, dv] of Object.entries(v)) if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
      } else if (k === 'on') {
        for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      } else if (k in el && ['value', 'checked', 'disabled', 'hidden', 'open', 'selected'].includes(k)) {
        el[k] = v;
      } else {
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false || child === true) return;
    if (Array.isArray(child)) { child.forEach(append); return; }
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  };
  children.forEach(append);
  return el;
}

export const clear = (node) => { if (node) node.replaceChildren(); };

/** 轻量提示标：界面只放一个小 ?，说明文字由 initTooltips() 的统一浮层在悬停/键盘聚焦时显示，不省略也不抢主视觉。 */
export function infoTip(text, extraClass = '') {
  const t = String(text || '');
  // 浮层由 initTooltips() 统一渲染；不要再设置原生 title，否则悬停时会同时出现两套提示。
  return h('span', {
    class: `info-tip${extraClass ? ' ' + extraClass : ''}`, tabindex: '0', role: 'note',
    'aria-label': t, dataset: { tip: t },
  });
}

export function setTip(el, text) {
  if (!el) return;
  const t = String(text || '');
  el.dataset.tip = t;
  el.setAttribute('aria-label', t);
  el.removeAttribute('title');
}

// ---------------------------------------------------------------------------
// 提示标浮层：全站只有这一层 JS 浮层（提示标自身不再用 CSS ::after，避免出现两套提示）。
// 按视口自适应：宽度随视口收敛、左右夹取在视口内、下方空间不足时向上翻转；
// 滚动与缩放时跟随，提示标被重绘摘掉时自动收起。
// ---------------------------------------------------------------------------
let tipLayer = null;
let tipOwner = null;
let tipRaf = 0;

function ensureTipLayer() {
  if (tipLayer && tipLayer.isConnected) return tipLayer;
  tipLayer = document.createElement('div');
  tipLayer.className = 'tip-layer';
  tipLayer.setAttribute('role', 'tooltip');
  tipLayer.hidden = true;
  document.body.appendChild(tipLayer);
  return tipLayer;
}

export function hideTip() {
  if (tipRaf) { cancelAnimationFrame(tipRaf); tipRaf = 0; }
  tipOwner = null;
  if (tipLayer) tipLayer.hidden = true;
}

function placeTip() {
  const layer = tipLayer;
  const owner = tipOwner;
  if (!layer || !owner) return;
  if (!owner.isConnected) { hideTip(); return; }
  const rect = owner.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) { hideTip(); return; }
  const vw = document.documentElement.clientWidth || window.innerWidth || 0;
  const vh = document.documentElement.clientHeight || window.innerHeight || 0;
  const margin = 10;
  const gap = 8;
  layer.style.maxWidth = `${Math.max(140, Math.min(320, vw - margin * 2))}px`;
  const lw = layer.offsetWidth;
  const lh = layer.offsetHeight;
  let top = rect.bottom + gap;
  if (top + lh > vh - margin) {
    const above = rect.top - gap - lh;
    top = above >= margin ? above : Math.max(margin, vh - margin - lh);
  }
  let left = rect.left + rect.width / 2 - lw / 2;
  if (left + lw > vw - margin) left = vw - margin - lw;
  if (left < margin) left = margin;
  layer.style.left = `${Math.round(left)}px`;
  layer.style.top = `${Math.round(top)}px`;
}

function showTip(owner) {
  const text = owner.dataset.tip || owner.getAttribute('aria-label') || '';
  if (!text) return;
  const layer = ensureTipLayer();
  layer.textContent = text;
  layer.hidden = false;
  tipOwner = owner;
  placeTip();
}

function schedulePlace() {
  if (!tipOwner || tipRaf) return;
  tipRaf = requestAnimationFrame(() => { tipRaf = 0; placeTip(); });
}

export function initTooltips() {
  if (document.body.dataset.tipLayerReady === '1') return;
  document.body.dataset.tipLayerReady = '1';
  const findTip = (target) => (target instanceof Element ? target.closest('.info-tip') : null);
  document.addEventListener('pointerover', (e) => {
    const tip = findTip(e.target);
    if (tip && tip !== tipOwner) showTip(tip);
  });
  document.addEventListener('pointerout', (e) => {
    const tip = findTip(e.target);
    if (tip && tip === tipOwner && !(e.relatedTarget instanceof Node && tip.contains(e.relatedTarget))) hideTip();
  });
  document.addEventListener('focusin', (e) => { const tip = findTip(e.target); if (tip) showTip(tip); });
  document.addEventListener('focusout', (e) => { const tip = findTip(e.target); if (tip && tip === tipOwner) hideTip(); });
  document.addEventListener('pointerdown', (e) => { if (!findTip(e.target)) hideTip(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideTip(); }, true);
  document.addEventListener('scroll', schedulePlace, true);
  window.addEventListener('resize', schedulePlace);
  // 视图重绘会把提示标直接摘掉，此时不会再有 pointerout：补一次检查，避免浮层悬空
  new MutationObserver(() => { if (tipOwner && !tipOwner.isConnected) hideTip(); })
    .observe(document.body, { childList: true, subtree: true });
}

/**
 * 焦点风格：区分指针与键盘操作。鼠标点选下拉/按钮后不保留焦点描边（避免"选完还留一条橙线"），
 * 键盘操作仍保留清晰的焦点环。
 */
export function initFocusMode() {
  if (document.body.dataset.focusModeReady === '1') return;
  document.body.dataset.focusModeReady = '1';
  const pointer = () => document.body.classList.add('is-pointer');
  const keyboard = () => document.body.classList.remove('is-pointer');
  document.addEventListener('pointerdown', pointer, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' || e.key.startsWith('Arrow') || e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') keyboard();
  }, true);
  // 鼠标选完下拉项后把焦点交还页面，下拉不会带着描边停在那里
  document.addEventListener('change', (e) => {
    const target = e.target;
    if (target instanceof HTMLSelectElement && document.body.classList.contains('is-pointer')) target.blur();
  }, true);
}
