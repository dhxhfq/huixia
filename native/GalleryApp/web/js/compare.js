import { getWorkflowDetail, imageUrl } from './api.js';
import { h, clear, infoTip } from './dom.js';
import { elements, showToast } from './view.js';
import { showFormModal } from './modal.js';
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

let pair = [null, null];
const views = [{ scale: 1, tx: 0, ty: 0 }, { scale: 1, tx: 0, ty: 0 }];
let syncView = true;
let detailToken = 0;
let compareMode = 'split'; // split 并排 | slider 滑动对比 | diff 像素差分
let poolFiles = null; // 调用方限定候选范围（如「重复与变体」的某一组），为空时用当前图库列表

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
    if (e.target === elements.compareModal) elements.compareModal.hidden = true;
  });
}

export async function openCompareDialog(files, opts = {}) {
  const list = (files || []).filter(Boolean).map((f) => (typeof f === 'string' ? { fullpath: f, name: f.split('\\').pop() } : f));
  if (list.length < 2) { showToast('双图对比需要 2 张图片'); return; }
  pair = [list[0], list[1]];
  poolFiles = Array.isArray(opts.pool) && opts.pool.length >= 2 ? opts.pool.filter(Boolean) : null;
  compareMode = ['split', 'slider', 'diff'].includes(opts.mode) ? opts.mode : 'split';
  resetViews();
  if (elements.lightbox) elements.lightbox.hidden = true;
  renderCompareShell();
  elements.compareModal.hidden = false;
  await loadDiffDetails();
}

function resetViews() {
  for (const v of views) { v.scale = 1; v.tx = 0; v.ty = 0; }
}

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

function renderCompareShell() {
  const box = elements.compareModalBox;
  clear(box);
  const optionList = (poolFiles || state.files).slice(0, 200);
  const makeSelect = (side) => h('select', {
    class: 'compare-select', title: side === 0 ? '更换左图' : '更换右图',
    on: { change: (e) => switchSide(side, e.target.value) },
  }, optionList.map((f) => h('option', {
    value: f.fullpath, text: f.name, selected: f.fullpath === pair[side]?.fullpath,
  })));

  box.appendChild(h('div', { class: 'compare-toolbar' },
    h('strong', { text: '双图对比' }),
    makeSelect(0), makeSelect(1),
    compareMode === 'split' ? h('button', { class: 'button', text: '适应窗口', on: { click: () => { resetViews(); applyView(0); applyView(1); } } }) : null,
    compareMode === 'split' ? h('button', { class: 'button', text: '放大', on: { click: () => updateTransform(0, { scale: Math.min(12, views[0].scale * 1.25) }) } }) : null,
    compareMode === 'split' ? h('button', { class: 'button', text: '缩小', on: { click: () => updateTransform(0, { scale: Math.max(0.1, views[0].scale / 1.25) }) } }) : null,
    compareMode === 'split' ? h('label', { style: 'display:flex;align-items:center;gap:4px;font-size:13px;cursor:pointer;white-space:nowrap;' },
      h('input', { type: 'checkbox', checked: syncView, on: { change: (e) => { syncView = e.target.checked; } } }),
      '同步缩放/平移') : null,
    h('button', { class: 'button', text: '⇄ 左右互换', on: { click: swapSides } }),
    h('span', { style: 'flex:1;' }),
    h('button', { class: 'button', text: '关闭对比 (Esc)', on: { click: () => { elements.compareModal.hidden = true; } } })));

  const modeBar = h('div', { class: 'compare-mode-bar' }, h('span', { class: 'module-card-meta', text: '查看方式：' }),
    infoTip('并排对比可同步缩放/平移；滑动对比拖动分界线查看左右两图；像素差分把两图亮度差放大为红色热图。两图按同比例等比显示，点「⇄ 左右互换」可切换源图 / 细化结果的位置。'),
    ...[['split', '并排对比'], ['slider', '滑动对比'], ['diff', '像素差分']].map(([m, label]) => h('button', {
      class: `button${compareMode === m ? ' button-primary' : ''}`, text: label, dataset: { compareMode: m },
      on: { click: () => { compareMode = m; renderCompareShell(); void loadDiffDetails(); } },
    })));
  box.appendChild(modeBar);

  const stageHost = h('div', { class: 'compare-stage-host' });
  box.appendChild(stageHost);
  box.appendChild(h('div', { class: 'diff-table-wrap' }, h('div', { class: 'module-card-meta', text: '正在读取两张图的生成参数…' })));
  renderStageInto(stageHost);
}

function renderStageInto(stageHost) {
  clear(stageHost);
  if (compareMode === 'slider') { stageHost.appendChild(buildSliderStage()); return; }
  if (compareMode === 'diff') { stageHost.appendChild(buildDiffStage()); return; }
  const stage = h('div', { class: 'compare-stage' });
  for (let i = 0; i < 2; i++) stage.appendChild(buildPane(i));
  stageHost.appendChild(stage);
}

function buildSliderStage() {
  const wrap = h('div');
  const stage = h('div', { class: 'compare-slider-stage', title: '按住左右拖动分界线' });
  const imgRight = h('img', { src: imageUrl(pair[1]), alt: pair[1]?.name || '', draggable: false });
  const imgLeft = h('img', { class: 'compare-slider-top', src: imageUrl(pair[0]), alt: pair[0]?.name || '', draggable: false });
  const handle = h('div', { class: 'compare-slider-handle', style: 'left:50%;' });
  stage.appendChild(imgRight); stage.appendChild(imgLeft); stage.appendChild(handle);
  const range = h('input', { type: 'range', min: '0', max: '100', value: '50', class: 'compare-slider-range', 'aria-label': '滑动对比分界位置' });
  const setPos = (p) => {
    const pos = Math.max(0, Math.min(100, Number(p)));
    imgLeft.style.clipPath = `inset(0 ${100 - pos}% 0 0)`;
    handle.style.left = pos + '%';
    range.value = String(pos);
  };
  range.addEventListener('input', () => setPos(range.value));
  let dragging = false;
  const onMove = (e) => {
    if (!dragging) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width > 0) setPos((e.clientX - rect.left) / rect.width * 100);
  };
  stage.addEventListener('pointerdown', (e) => { dragging = true; stage.setPointerCapture?.(e.pointerId); onMove(e); });
  stage.addEventListener('pointermove', onMove);
  stage.addEventListener('pointerup', () => { dragging = false; });
  stage.addEventListener('pointercancel', () => { dragging = false; });
  setPos(50);
  wrap.appendChild(stage);
  wrap.appendChild(h('div', { class: 'compare-slider-labels' },
    h('span', { text: `左：${pair[0]?.name || ''}（拖动分界线前可见）` }),
    h('span', { text: `右：${pair[1]?.name || ''}` })));
  wrap.appendChild(range);
  return wrap;
}

function buildDiffStage() {
  const wrap = h('div', { class: 'compare-diff-wrap' });
  const canvas = h('canvas', { class: 'compare-diff-canvas' });
  wrap.appendChild(canvas);
  const note = h('div', { class: 'module-card-meta', style: 'margin-top:6px;', text: '正在计算像素差分…' });
  const root = h('div', null, wrap, note);
  const load = (src) => new Promise((resolve, reject) => {
    const im = new Image(); im.onload = () => resolve(im); im.onerror = () => reject(new Error('图片读取失败')); im.src = src;
  });
  Promise.all([load(imageUrl(pair[0])), load(imageUrl(pair[1]))]).then(([a, b]) => {
    const w = Math.min(960, Math.max(a.naturalWidth, b.naturalWidth, 1));
    const hgt = Math.max(1, Math.round(w * (Math.max(a.naturalHeight, b.naturalHeight, 1) / Math.max(a.naturalWidth, b.naturalWidth, 1))));
    canvas.width = w; canvas.height = hgt;
    const draw = (im) => {
      const c = document.createElement('canvas'); c.width = w; c.height = hgt;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.fillStyle = '#111'; g.fillRect(0, 0, w, hgt);
      g.drawImage(im, 0, 0, w, hgt);
      return g.getImageData(0, 0, w, hgt).data;
    };
    const da = draw(a), db = draw(b);
    const ctx = canvas.getContext('2d');
    const out = ctx.createImageData(w, hgt);
    let changed = 0, total = 0, sumDiff = 0;
    for (let i = 0; i < da.length; i += 4) {
      const d = (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2])) / 3;
      sumDiff += d; total++;
      if (d > 8) changed++;
      const boosted = Math.min(255, Math.round(d * 4));
      out.data[i] = boosted; out.data[i + 1] = Math.round(boosted * 0.25); out.data[i + 2] = Math.round(boosted * 0.25); out.data[i + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
    const sameSize = a.naturalWidth === b.naturalWidth && a.naturalHeight === b.naturalHeight;
    note.textContent = `差异像素占比 ${(changed / Math.max(1, total) * 100).toFixed(2)}%，平均亮度差 ${(sumDiff / Math.max(1, total)).toFixed(1)}（越亮表示差异越大）${sameSize ? '' : '；两图分辨率不同，已拉伸到同一画布比较'}`;
  }).catch((e) => { note.textContent = '差分计算失败：' + e.message; });
  return root;
}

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
    pane.setPointerCapture(e.pointerId);
  });
  pane.addEventListener('pointermove', (e) => {
    if (!drag) return;
    updateTransform(idx, { tx: drag.tx + (e.clientX - drag.x), ty: drag.ty + (e.clientY - drag.y) });
  });
  pane.addEventListener('pointerup', () => { drag = null; });
  pane.addEventListener('pointercancel', () => { drag = null; });
  return pane;
}

async function switchSide(side, fullpath) {
  const source = poolFiles || state.files;
  const picked = source.find((f) => f.fullpath === fullpath) || { fullpath, name: fullpath.split('\\').pop() };
  pair[side] = picked;
  resetViews();
  renderCompareShell();
  await loadDiffDetails();
}

function swapSides() {
  pair = [pair[1], pair[0]];
  resetViews();
  renderCompareShell();
  void loadDiffDetails();
}

async function loadDiffDetails() {
  const token = ++detailToken;
  const wrap = elements.compareModalBox.querySelector('.diff-table-wrap');
  try {
    const [da, db] = await Promise.all([
      getWorkflowDetail(pair[0].fullpath),
      getWorkflowDetail(pair[1].fullpath),
    ]);
    if (token !== detailToken || !wrap) return;
    renderDiffTable(wrap, da, db);
  } catch (e) {
    if (token !== detailToken || !wrap) return;
    clear(wrap);
    wrap.appendChild(h('div', { class: 'module-card-meta', text: '参数读取失败：' + e.message }));
  }
}

function exifPrompts(exif) {
  let pos = (exif || '').trim(), neg = '';
  const stepsAt = pos.lastIndexOf('\nSteps:');
  if (stepsAt >= 0) pos = pos.slice(0, stepsAt).trim();
  const negAt = pos.indexOf('Negative prompt:');
  if (negAt >= 0) { neg = pos.slice(negAt + 16).replace(/^[,\s]+/, '').trim(); pos = pos.slice(0, negAt).trim(); }
  return { pos, neg };
}

function buildDiffRows(da, db) {
  const gpA = da.graph_params || {}, gpB = db.graph_params || {};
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
  const pA = exifPrompts(da.exif), pB = exifPrompts(db.exif);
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
