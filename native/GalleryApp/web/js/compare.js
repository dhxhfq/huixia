import { getWorkflowDetail, imageUrl, thumbnailUrl } from './api.js';
import { h, clear, infoTip } from './dom.js';
import { elements, showToast } from './view.js';
import { state, uiHooks } from './state.js';

const GRAPH_PARAM_LABELS = [
  ['model', '主模型 Model'],
  ['clip', '文本编码器 CLIP'],
  ['vae', 'VAE'],
  ['steps', '采样步数 Steps'],
  ['cfg', 'CFG 引导强度'],
  ['sampler', '采样器 Sampler'],
  ['scheduler', '调度器 Scheduler'],
  ['seed', '随机种子 Seed'],
  ['denoise', '重绘幅度 Denoise'],
  ['loras', 'LoRA 组合'],
];

const MODE_TABS = [['split', '并排对比'], ['slider', '滑动对比'], ['diff', '像素差分']];
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_CLOSE = 'M4 4l8 8M12 4l-8 8';
const ICON_SWAP = 'M3 6h10M10 3l3 3-3 3M13 10H3M6 7l-3 3 3 3';

let pair = [null, null];
const views = [{ scale: 1, tx: 0, ty: 0 }, { scale: 1, tx: 0, ty: 0 }];
let syncView = true;
let detailToken = 0;
let compareMode = 'split'; // split 并排 | slider 滑动对比 | diff 像素差分
let poolFiles = null; // 调用方限定候选范围（如「重复与变体」的某一组），为空时用当前图库列表
let sliderPos = 50; // 滑动对比分界位置（百分比）
let detailCache = new Map(); // fullpath -> 详情 Promise：切换查看方式不再重复拉取
let stageCleanup = null; // 舞台尺寸监听 / 计算任务回收
let pickerEl = null;
let pickerSide = -1;
let pickerCleanup = null;

/** 小图标：与侧栏圆钮同一套线性风格，颜色跟随 currentColor。 */
function icon(path, size = 14) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const node = document.createElementNS(SVG_NS, 'path');
  node.setAttribute('d', path);
  svg.appendChild(node);
  return svg;
}

export function initCompareModule() {
  uiHooks.openCompare = (files, opts) => void openCompareDialog(files, opts);
  elements.batchCompareBtn?.addEventListener('click', () => {
    const chosen = state.files.filter((f) => state.selectedPaths.has(f.fullpath));
    if (chosen.length !== 2) { showToast('请先勾选正好 2 张图片再对比'); return; }
    void openCompareDialog(chosen);
  });
  elements.compareCurrentBtn?.addEventListener('click', () => {
    const cur = state.files[state.activeIndex];
    if (!cur) return;
    const other = state.files.find((f) => f.fullpath !== cur.fullpath) || cur;
    void openCompareDialog([cur, other]);
  });
  elements.compareModal?.addEventListener('click', (e) => {
    if (e.target === elements.compareModal) closeCompare();
  });
  // 弹层被任何路径关闭（Esc / 关闭钮 / 点遮罩）都要收掉换图选择器与舞台监听
  if (elements.compareModal) {
    new MutationObserver(() => { if (elements.compareModal.hidden) teardownCompare(); })
      .observe(elements.compareModal, { attributes: true, attributeFilter: ['hidden'] });
  }
}

export async function openCompareDialog(files, opts = {}) {
  const list = (files || []).filter(Boolean).map((f) => (typeof f === 'string' ? { fullpath: f, name: f.split('\\').pop() } : f));
  if (list.length < 2) { showToast('双图对比需要 2 张图片'); return; }
  pair = [list[0], list[1]];
  poolFiles = Array.isArray(opts.pool) && opts.pool.length >= 2 ? opts.pool.filter(Boolean) : null;
  compareMode = ['split', 'slider', 'diff'].includes(opts.mode) ? opts.mode : 'split';
  detailCache = new Map();
  resetPairState();
  if (elements.lightbox) elements.lightbox.hidden = true;
  renderShell();
  elements.compareModal.hidden = false;
  await loadDiffDetails();
}

function resetPairState() {
  for (const v of views) { v.scale = 1; v.tx = 0; v.ty = 0; }
  sliderPos = 50;
}

function closeCompare() {
  if (elements.compareModal) elements.compareModal.hidden = true;
  teardownCompare();
}

function teardownCompare() {
  closePicker();
  disposeStage();
}

function disposeStage() {
  if (stageCleanup) { const fn = stageCleanup; stageCleanup = null; fn(); }
}

// ---------------------------------------------------------------------------
// 视图状态（并排对比的缩放 / 平移）
// ---------------------------------------------------------------------------
function applyView(idx) {
  const pane = document.querySelector(`.compare-pane[data-pane="${idx}"]`);
  const img = pane?.querySelector('img');
  if (!img) return;
  const v = views[idx];
  img.style.transform = `translate(${v.tx.toFixed(1)}px, ${v.ty.toFixed(1)}px) scale(${v.scale.toFixed(4)})`;
  const label = pane.querySelector('.compare-pane-label');
  if (label) label.textContent = `${idx === 0 ? '左' : '右'}：${pair[idx]?.name || ''} · ${(v.scale * 100).toFixed(0)}%`;
}

function updateTransform(idx, next) {
  Object.assign(views[idx], next);
  if (syncView) Object.assign(views[1 - idx], next);
  applyView(0);
  applyView(1);
}

// ---------------------------------------------------------------------------
// 外壳：头部（图位缩略图 + 互换 + 关闭）/ 查看方式 / 舞台 / 参数差异表
// ---------------------------------------------------------------------------
function renderShell() {
  const box = elements.compareModalBox;
  if (!box) return;
  teardownCompare();
  clear(box);
  box.appendChild(buildHead());
  box.appendChild(buildModeBar());
  box.appendChild(h('div', { class: 'compare-stage-host' }));
  box.appendChild(h('div', { class: 'diff-table-wrap' }, h('div', { class: 'module-card-meta', text: '正在读取两张图的生成参数…' })));
  renderStage();
}

function buildHead() {
  const slots = [0, 1].map((side) => h('button', {
    class: 'compare-slot', type: 'button',
    title: `${side === 0 ? '左图' : '右图'}：点击更换`,
    'aria-label': `更换${side === 0 ? '左图' : '右图'}，当前为 ${pair[side]?.name || ''}`,
    on: { click: (e) => togglePicker(side, e.currentTarget) },
  },
  h('img', { src: thumbnailUrl(pair[side], 96), alt: '', draggable: false }),
  h('span', { class: 'compare-slot-text' },
    h('span', { class: 'compare-slot-side', text: side === 0 ? '左图' : '右图' }),
    h('span', { class: 'compare-slot-name', text: pair[side]?.name || '' }))));

  return h('div', { class: 'compare-head' },
    h('div', { class: 'compare-title' },
      h('span', { text: '双图对比' }),
      infoTip('并排对比可同步缩放/平移；滑动对比拖动分界线查看左右两图；像素差分把两图亮度差放大为红色热图。点图位缩略图可换图，「⇄」互换左右，Esc 关闭。')),
    h('div', { class: 'compare-pair' },
      slots[0],
      h('button', {
        class: 'compare-icon-btn', type: 'button', title: '左右互换', 'aria-label': '左右互换',
        on: { click: () => { void swapSides(); } },
      }, icon(ICON_SWAP, 14)),
      slots[1]),
    h('button', {
      class: 'circle-back-btn compare-close-btn', type: 'button', title: '关闭对比 (Esc)', 'aria-label': '关闭对比',
      on: { click: closeCompare },
    }, icon(ICON_CLOSE, 13)));
}

function buildModeBar() {
  const tabs = h('div', { class: 'compare-mode-tabs', role: 'tablist' }, MODE_TABS.map(([mode, label]) => h('button', {
    class: `button${compareMode === mode ? ' button-primary' : ''}`, type: 'button', role: 'tab',
    'aria-selected': String(compareMode === mode), dataset: { compareMode: mode }, text: label,
    on: { click: () => setMode(mode) },
  })));
  return h('div', { class: 'compare-mode-bar' },
    h('span', { class: 'compare-mode-label', text: '查看方式' }),
    tabs,
    h('div', { class: 'compare-mode-tools' }, ...buildModeTools()));
}

function buildModeTools() {
  if (compareMode === 'split') {
    return [
      h('button', { class: 'button', type: 'button', text: '适应窗口', on: { click: () => { resetPairState(); applyView(0); applyView(1); } } }),
      h('button', { class: 'button', type: 'button', text: '放大', on: { click: () => updateTransform(0, { scale: Math.min(12, views[0].scale * 1.25) }) } }),
      h('button', { class: 'button', type: 'button', text: '缩小', on: { click: () => updateTransform(0, { scale: Math.max(0.1, views[0].scale / 1.25) }) } }),
      h('label', { class: 'ui-check' },
        h('input', { type: 'checkbox', checked: syncView, on: { change: (e) => { syncView = e.target.checked; } } }),
        h('span', { text: '同步缩放/平移' })),
    ];
  }
  if (compareMode === 'slider') {
    return [
      h('span', { class: 'compare-mode-hint', text: '拖动画面调整分界' }),
      h('button', { class: 'button', type: 'button', text: '分界居中', on: { click: () => setSliderPos(50) } }),
    ];
  }
  return [h('span', { class: 'compare-mode-hint', text: '红色越亮表示两图差异越大' })];
}

function setMode(mode) {
  if (mode === compareMode) return;
  compareMode = mode;
  const box = elements.compareModalBox;
  if (!box) return;
  const oldBar = box.querySelector('.compare-mode-bar');
  if (oldBar) oldBar.replaceWith(buildModeBar());
  renderStage();
  void loadDiffDetails();
}

function renderStage() {
  const host = elements.compareModalBox?.querySelector('.compare-stage-host');
  if (!host) return;
  disposeStage();
  clear(host);
  if (compareMode === 'slider') { host.appendChild(buildSliderStage()); return; }
  if (compareMode === 'diff') { host.appendChild(buildDiffStage()); return; }
  const stage = h('div', { class: 'compare-stage' });
  stage.appendChild(buildPane(0));
  stage.appendChild(buildPane(1));
  host.appendChild(stage);
}

// ---------------------------------------------------------------------------
// 舞台自适应：画框尺寸 = 容器可用区域 ∩ 图片真实宽高比，分界线因此与图片内容严格对齐
// ---------------------------------------------------------------------------
function fitInto(box, frame, ratio) {
  if (!box || !frame || !(ratio > 0)) return;
  const cs = getComputedStyle(box);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const availW = box.clientWidth - padX;
  const availH = box.clientHeight - padY;
  if (availW <= 0 || availH <= 0) return;
  let w = availW;
  let hgt = w / ratio;
  if (hgt > availH) { hgt = availH; w = hgt * ratio; }
  frame.style.width = `${Math.max(1, Math.floor(w))}px`;
  frame.style.height = `${Math.max(1, Math.floor(hgt))}px`;
}

function watchFit(box, frame, ratioOf) {
  let disposed = false;
  const fit = () => { if (!disposed && frame.isConnected) fitInto(box, frame, ratioOf()); };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
  observer?.observe(box);
  fit();
  return () => { disposed = true; observer?.disconnect(); };
}

function ratioOfImage(img, fallback = 16 / 9) {
  return img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : fallback;
}

// ---------------------------------------------------------------------------
// 滑动对比
// ---------------------------------------------------------------------------
function setSliderPos(pos) {
  sliderPos = Math.max(0, Math.min(100, Number(pos) || 0));
  const frame = elements.compareModalBox?.querySelector('.compare-slider-frame');
  if (frame) applySliderPos(frame);
}

function applySliderPos(frame) {
  const top = frame.querySelector('.compare-slider-top');
  const divider = frame.querySelector('.compare-slider-divider');
  const pos = Math.max(0, Math.min(100, sliderPos));
  if (top) top.style.clipPath = `inset(0 ${100 - pos}% 0 0)`;
  if (divider) divider.style.left = `${pos}%`;
  frame.setAttribute('aria-valuenow', String(Math.round(pos)));
}

function buildSliderStage() {
  const frame = h('div', {
    class: 'compare-slider-frame', tabindex: '0', role: 'slider',
    'aria-label': '滑动对比分界位置', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(sliderPos)),
  });
  const imgRight = h('img', { src: imageUrl(pair[1]), alt: pair[1]?.name || '', draggable: false });
  const imgLeft = h('img', { class: 'compare-slider-top', src: imageUrl(pair[0]), alt: pair[0]?.name || '', draggable: false });
  const divider = h('div', { class: 'compare-slider-divider' }, h('div', { class: 'compare-slider-knob', text: '⇄' }));
  const tagLeft = h('div', { class: 'compare-slider-tag is-left', text: `左：${pair[0]?.name || ''}` });
  const tagRight = h('div', { class: 'compare-slider-tag is-right', text: `右：${pair[1]?.name || ''}` });
  frame.append(imgRight, imgLeft, divider, tagLeft, tagRight);

  const hint = h('div', { class: 'compare-slider-hint', text: '拖动画面调整分界；键盘 ←/→ 微调（Shift 快调），双击回到中间' });
  const body = h('div', { class: 'compare-slider-body' }, frame);
  const root = h('div', { class: 'compare-slider' }, body, hint);

  const setFromClientX = (x) => {
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0) return;
    sliderPos = Math.max(0, Math.min(100, (x - rect.left) / rect.width * 100));
    applySliderPos(frame);
  };

  let dragging = false;
  frame.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    try { frame.setPointerCapture(e.pointerId); } catch { /* 合成事件没有可捕获的指针 */ }
    setFromClientX(e.clientX);
    e.preventDefault();
  });
  frame.addEventListener('pointermove', (e) => { if (dragging) setFromClientX(e.clientX); });
  const endDrag = () => { dragging = false; };
  frame.addEventListener('pointerup', endDrag);
  frame.addEventListener('pointercancel', endDrag);
  frame.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 2;
    let next = null;
    if (e.key === 'ArrowLeft') next = sliderPos - step;
    else if (e.key === 'ArrowRight') next = sliderPos + step;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = 100;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    sliderPos = Math.max(0, Math.min(100, next));
    applySliderPos(frame);
  });
  frame.addEventListener('dblclick', () => { sliderPos = 50; applySliderPos(frame); });

  applySliderPos(frame);
  let stopFit = null;
  const startFit = () => {
    stopFit?.();
    stopFit = watchFit(body, frame, () => ratioOfImage(imgRight));
  };
  const onLoad = () => {
    if (!frame.isConnected) return;
    startFit();
    const ra = ratioOfImage(imgLeft, 0);
    const rb = ratioOfImage(imgRight, 0);
    if (ra > 0 && rb > 0 && Math.abs(ra - rb) / Math.max(ra, rb) > 0.01) {
      hint.textContent = '两图画幅不同：分界线按右图对齐，左图按比例居中显示';
    }
  };
  imgRight.addEventListener('load', onLoad);
  imgLeft.addEventListener('load', onLoad);
  if (imgRight.complete) onLoad(); else startFit();
  stageCleanup = () => { stopFit?.(); };
  return root;
}

// ---------------------------------------------------------------------------
// 像素差分
// ---------------------------------------------------------------------------
function buildDiffStage() {
  const canvas = h('canvas', { class: 'compare-diff-canvas' });
  const stats = h('div', { class: 'compare-diff-stats' }, h('span', { class: 'module-card-meta', text: '正在计算像素差分…' }));
  const legend = h('div', { class: 'compare-diff-legend' },
    h('span', { class: 'compare-diff-scale' }, h('span', { text: '差异小' }), h('i'), h('span', { text: '差异大' })),
    stats);
  const stage = h('div', { class: 'compare-diff-stage' }, canvas);
  const root = h('div', { class: 'compare-diff' }, stage, legend);

  let disposed = false;
  let stopFit = null;
  stageCleanup = () => { disposed = true; stopFit?.(); };

  const load = (src) => new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('图片读取失败'));
    im.src = src;
  });

  Promise.all([load(imageUrl(pair[0])), load(imageUrl(pair[1]))]).then(([a, b]) => {
    if (disposed || !root.isConnected) return;
    const w = Math.min(960, Math.max(a.naturalWidth, b.naturalWidth, 1));
    const hgt = Math.max(1, Math.round(w * (Math.max(a.naturalHeight, b.naturalHeight, 1) / Math.max(a.naturalWidth, b.naturalWidth, 1))));
    canvas.width = w;
    canvas.height = hgt;
    const draw = (im) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = hgt;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.fillStyle = '#111';
      g.fillRect(0, 0, w, hgt);
      g.drawImage(im, 0, 0, w, hgt);
      return g.getImageData(0, 0, w, hgt).data;
    };
    const da = draw(a);
    const db = draw(b);
    const ctx = canvas.getContext('2d');
    const out = ctx.createImageData(w, hgt);
    let changed = 0;
    let total = 0;
    let sumDiff = 0;
    let maxDiff = 0;
    for (let i = 0; i < da.length; i += 4) {
      const d = (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2])) / 3;
      sumDiff += d;
      total++;
      if (d > maxDiff) maxDiff = d;
      if (d > 8) changed++;
      const boosted = Math.min(255, Math.round(d * 4));
      out.data[i] = boosted;
      out.data[i + 1] = Math.round(boosted * 0.25);
      out.data[i + 2] = Math.round(boosted * 0.25);
      out.data[i + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
    stopFit = watchFit(stage, canvas, () => w / hgt);

    const sameSize = a.naturalWidth === b.naturalWidth && a.naturalHeight === b.naturalHeight;
    clear(stats);
    stats.append(
      h('span', { class: 'badge warn', text: `差异像素 ${(changed / Math.max(1, total) * 100).toFixed(2)}%` }),
      h('span', { class: 'badge', text: `平均亮度差 ${(sumDiff / Math.max(1, total)).toFixed(1)}` }),
      h('span', { class: 'badge', text: `最大差 ${maxDiff.toFixed(0)}` }),
      h('span', { class: 'badge', text: `${a.naturalWidth}×${a.naturalHeight} ↔ ${b.naturalWidth}×${b.naturalHeight}` }));
    if (!sameSize) stats.appendChild(h('span', { class: 'module-card-meta', text: '两图分辨率不同，已拉伸到同一画布比较' }));
  }).catch((e) => {
    if (disposed || !root.isConnected) return;
    clear(stats);
    stats.appendChild(h('span', { class: 'module-card-meta', text: '差分计算失败：' + e.message }));
  });
  return root;
}

// ---------------------------------------------------------------------------
// 并排对比
// ---------------------------------------------------------------------------
function buildPane(idx) {
  const pane = h('div', { class: 'compare-pane', dataset: { pane: String(idx) } });
  const img = h('img', { src: imageUrl(pair[idx]), alt: pair[idx]?.name || '', draggable: false });
  pane.appendChild(img);
  pane.appendChild(h('div', { class: 'compare-pane-label', text: `${idx === 0 ? '左' : '右'}：${pair[idx]?.name || ''} · 100%` }));

  pane.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    updateTransform(idx, { scale: Math.min(12, Math.max(0.1, views[idx].scale * factor)) });
  }, { passive: false });

  let drag = null;
  pane.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, tx: views[idx].tx, ty: views[idx].ty };
    try { pane.setPointerCapture(e.pointerId); } catch { /* 合成事件没有可捕获的指针 */ }
  });
  pane.addEventListener('pointermove', (e) => {
    if (!drag) return;
    updateTransform(idx, { tx: drag.tx + (e.clientX - drag.x), ty: drag.ty + (e.clientY - drag.y) });
  });
  pane.addEventListener('pointerup', () => { drag = null; });
  pane.addEventListener('pointercancel', () => { drag = null; });
  return pane;
}

// ---------------------------------------------------------------------------
// 换图选择器：小图网格，替代原文字下拉
// ---------------------------------------------------------------------------
function togglePicker(side, anchor) {
  if (pickerEl && pickerSide === side) { closePicker(); return; }
  openPicker(side, anchor);
}

function openPicker(side, anchor) {
  closePicker();
  const source = (poolFiles || state.files).slice(0, 200);
  const other = pair[1 - side]?.fullpath;
  const grid = h('div', { class: 'compare-picker-grid' }, source.map((f) => {
    const isCurrent = f.fullpath === pair[side]?.fullpath;
    const isOther = f.fullpath === other;
    return h('button', {
      class: `compare-picker-item${isCurrent ? ' is-current' : ''}${isOther ? ' is-other' : ''}`,
      type: 'button', title: isOther ? `${f.name}（右侧正在使用）` : f.name, 'aria-label': f.name,
      on: { click: () => { closePicker(); void switchSide(side, f.fullpath); } },
    }, h('img', { src: thumbnailUrl(f, 120), alt: '', loading: 'lazy', draggable: false }));
  }));
  const el = h('div', { class: 'compare-picker', role: 'dialog', 'aria-label': side === 0 ? '选择左图' : '选择右图' },
    h('div', { class: 'compare-picker-head' },
      h('span', { text: `${side === 0 ? '左图' : '右图'} · ${source.length} 张候选` }),
      h('button', {
        class: 'compare-icon-btn', type: 'button', title: '关闭', 'aria-label': '关闭选择器',
        on: { click: closePicker },
      }, icon(ICON_CLOSE, 12))),
    grid);
  document.body.appendChild(el);
  pickerEl = el;
  pickerSide = side;

  const vw = document.documentElement.clientWidth || window.innerWidth || 0;
  const vh = document.documentElement.clientHeight || window.innerHeight || 0;
  const rect = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  const hgt = el.offsetHeight;
  let left = rect.left;
  if (left + w > vw - 10) left = vw - 10 - w;
  if (left < 10) left = 10;
  let top = rect.bottom + 6;
  if (top + hgt > vh - 10) top = Math.max(10, rect.top - 6 - hgt);
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
  el.querySelector('.is-current')?.scrollIntoView({ block: 'nearest' });

  const onPointerDown = (e) => {
    if (!el.contains(e.target) && !anchor.contains(e.target)) closePicker();
  };
  const onKeyDown = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation(); // 只关选择器，不要连带关掉对比弹层
    closePicker();
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  pickerCleanup = () => {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
  };
}

function closePicker() {
  if (pickerCleanup) { const fn = pickerCleanup; pickerCleanup = null; fn(); }
  if (pickerEl) { pickerEl.remove(); pickerEl = null; }
  pickerSide = -1;
}

// ---------------------------------------------------------------------------
// 换图 / 互换 / 参数差异表
// ---------------------------------------------------------------------------
async function switchSide(side, fullpath) {
  const source = poolFiles || state.files;
  const picked = source.find((f) => f.fullpath === fullpath) || { fullpath, name: fullpath.split('\\').pop() };
  if (!picked || picked.fullpath === pair[side]?.fullpath) return;
  pair[side] = picked;
  resetPairState();
  renderShell();
  await loadDiffDetails();
}

async function swapSides() {
  pair = [pair[1], pair[0]];
  resetPairState();
  renderShell();
  await loadDiffDetails();
}

function detailFor(path) {
  let pending = detailCache.get(path);
  if (!pending) {
    pending = getWorkflowDetail(path).catch((e) => { detailCache.delete(path); throw e; });
    detailCache.set(path, pending);
  }
  return pending;
}

async function loadDiffDetails() {
  const token = ++detailToken;
  const wrap = elements.compareModalBox?.querySelector('.diff-table-wrap');
  if (!wrap || !pair[0] || !pair[1]) return;
  try {
    const [da, db] = await Promise.all([detailFor(pair[0].fullpath), detailFor(pair[1].fullpath)]);
    if (token !== detailToken || !wrap.isConnected) return;
    renderDiffTable(wrap, da, db);
  } catch (e) {
    if (token !== detailToken || !wrap.isConnected) return;
    clear(wrap);
    wrap.appendChild(h('div', { class: 'module-card-meta', text: '参数读取失败：' + e.message }));
  }
}

function exifPrompts(exif) {
  let pos = (exif || '').trim();
  let neg = '';
  const stepsAt = pos.lastIndexOf('\nSteps:');
  if (stepsAt >= 0) pos = pos.slice(0, stepsAt).trim();
  const negAt = pos.indexOf('Negative prompt:');
  if (negAt >= 0) { neg = pos.slice(negAt + 16).replace(/^[,\s]+/, '').trim(); pos = pos.slice(0, negAt).trim(); }
  return { pos, neg };
}

function buildDiffRows(da, db) {
  const gpA = da.graph_params || {};
  const gpB = db.graph_params || {};
  const rows = [];
  for (const [key, label] of GRAPH_PARAM_LABELS) {
    rows.push({ label, a: gpA[key] || '—', b: gpB[key] || '—' });
  }
  const sizeA = da.width && da.height ? `${da.width}×${da.height}` : '—';
  const sizeB = db.width && db.height ? `${db.width}×${db.height}` : '—';
  rows.push({ label: '图像尺寸（像素）', a: sizeA, b: sizeB });

  const pa = Object.fromEntries((da.params_pairs || []).map((p) => [p.key, p.value]));
  const pb = Object.fromEntries((db.params_pairs || []).map((p) => [p.key, p.value]));
  const skip = new Set(['Steps', 'CFG scale', 'Seed', 'Sampler', 'Schedule type', 'Size', 'Model', 'Model hash']);
  for (const k of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
    if (skip.has(k) || k === 'VAE') continue;
    rows.push({ label: k, a: pa[k] || '—', b: pb[k] || '—' });
  }
  const pA = exifPrompts(da.exif);
  const pB = exifPrompts(db.exif);
  rows.push({ label: '正向提示词', a: pA.pos || '—', b: pB.pos || '—' });
  rows.push({ label: '负向提示词', a: pA.neg || '—', b: pB.neg || '—' });
  return rows.map((r) => ({ ...r, changed: String(r.a) !== String(r.b) }));
}

function renderDiffTable(wrap, da, db) {
  clear(wrap);
  const rows = buildDiffRows(da, db);
  const changedCount = rows.filter((r) => r.changed).length;
  const table = h('table', { class: 'diff-table' },
    h('thead', null, h('tr', null, h('th', { text: '对比项' }), h('th', { text: `左图：${pair[0]?.name || ''}` }), h('th', { text: `右图：${pair[1]?.name || ''}` }))),
    h('tbody', { id: 'compareDiffBody' },
      rows.map((r) => h('tr', { class: r.changed ? 'changed' : '', dataset: { changed: String(r.changed) } },
        h('td', { text: r.label }), h('td', { text: r.a }), h('td', { text: r.b })))));
  wrap.dataset.changedCount = String(changedCount);
  wrap.appendChild(h('div', { class: 'module-card-meta', style: 'padding:8px 0;', text: `共 ${rows.length} 项对比，其中 ${changedCount} 项存在差异（橙色高亮行）` }));
  wrap.appendChild(table);
}
