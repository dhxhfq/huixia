import { getDuplicates, scanDuplicates, getDuplicateStatus, getRecycleDirAsync, moveFiles, thumbnailUrl } from './api.js';
import { h, clear, infoTip } from './dom.js';
import { elements, askConfirm, showToast } from './view.js';
import { openCustomModal } from './modal.js';
import { state } from './state.js';

let hooks = {};
let threshold = 8;
let activeTab = 'exact';
let data = null;
let pollTimer = null;
let loading = false;
let autoScanStarted = false;

export function initDuplicatesModule(outerHooks) { hooks = outerHooks || {}; }

function fmtBytes(n) {
  if (!n) return '—';
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
}

function stopPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

async function pollScan() {
  stopPoll();
  pollTimer = setInterval(async () => {
    try {
      const st = await getDuplicateStatus();
      updateScanHint(st);
      if (!st.running) {
        stopPoll();
        await loadDuplicatesView();
      }
    } catch { stopPoll(); }
  }, 700);
}

function updateScanHint(st) {
  const el = document.getElementById('dupScanHint');
  if (!el) return;
  if (st && st.running) el.textContent = `正在后台计算缩略图哈希：${st.processed || 0} / ${st.total || 0}…`;
  else el.textContent = '';
}

export async function loadDuplicatesView() {
  const host = elements.duplicatesView;
  if (!host) return;
  if (loading) return;
  loading = true;
  try {
    data = await getDuplicates(threshold);
  } catch (e) {
    clear(host);
    host.appendChild(h('div', { class: 'empty-panel', text: '重复与变体数据加载失败：' + e.message }));
    loading = false;
    return;
  }
  loading = false;
  render(host);
  const st = data.status || {};
  if (st.running) { updateScanHint(st); void pollScan(); }
  else if (!autoScanStarted && Number(data.indexed_hashes || 0) === 0 && Number(state.total || 0) > 0) {
    autoScanStarted = true;
    void startScan();
  }
}

async function startScan() {
  try {
    const st = await scanDuplicates();
    updateScanHint(st);
    if (st.running) void pollScan();
    else await loadDuplicatesView();
  } catch (e) { showToast('扫描失败：' + e.message); }
}

function tabsMeta() {
  return [
    { id: 'exact', label: `精确重复（${data.exact_count ?? 0}）` },
    { id: 'near', label: `近似重复（${data.near_count ?? 0}）` },
    { id: 'variants', label: `同提示词变体（${data.variant_count ?? 0}）` },
  ];
}

function render(host) {
  clear(host);
  const toolbar = h('div', { class: 'module-toolbar dup-tools' },
    infoTip('只做分组找出来，不自动删。勾选不要的图后统一移到回收站，需二次确认。'),
    h('span', { class: 'toolbar-spacer' }),
    h('label', { style: 'display:flex;align-items:center;gap:6px;font-size:13px;' }, '近似判定：',
      h('select', { class: 'button', value: String(threshold), on: { change: (e) => { threshold = Number(e.target.value) || 8; void loadDuplicatesView(); } } },
        h('option', { value: '4', text: '很接近（≤4 位）' }),
        h('option', { value: '6', text: '较接近（≤6 位）' }),
        h('option', { value: '8', text: '标准（≤8 位）' }))),
    h('button', { class: 'button', text: '↻ 刷新分组', on: { click: () => void loadDuplicatesView() } }),
    h('button', { class: 'button', text: '重新扫描哈希', on: { click: () => void startScan() } }));
  // 让阈值下拉默认选中当前值（dom.js 对 select 的 value 在 option 之前设置会失效，这里补一次）
  const sel = toolbar.querySelector('select');
  if (sel) sel.value = String(threshold);

  const tabBar = h('div', { class: 'snippet-cat-tabs tab-seg' });
  for (const t of tabsMeta()) {
    tabBar.appendChild(h('button', {
      class: `button${activeTab === t.id ? ' button-primary' : ''}`, text: t.label,
      on: { click: () => { activeTab = t.id; render(host); } },
    }));
  }
  host.appendChild(h('div', { class: 'sticky-ops ops-inline dup-ops' }, tabBar, toolbar));
  host.appendChild(h('div', { id: 'dupScanHint', class: 'module-card-meta', style: 'margin:4px 0 8px;' }));
  host.appendChild(h('div', { class: 'module-card-meta', style: 'margin:0 0 8px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;' },
    h('span', { text: `已计算缩略图哈希 ${data.indexed_hashes ?? 0} 张` }),
    infoTip('近似重复按 64 位 dHash 汉明距离判定（阈值越严格越只保留更像的）；同提示词变体按正向提示词哈希分组，并统计不同 seed 数量。')));

  let groups = [];
  if (activeTab === 'exact') groups = data.exact || [];
  else if (activeTab === 'near') groups = data.near || [];
  else groups = data.variants || [];

  if (!groups.length) {
    const tip = activeTab === 'exact'
      ? '没有发现内容完全相同的重复文件。'
      : activeTab === 'near'
        ? '没有发现近似重复图片（可先把上方阈值调宽到 6 或 8 再试）。'
        : '没有发现共用同一段正向提示词的变体（至少 2 张同提示词才会分组）。';
    host.appendChild(h('div', { class: 'empty-panel', text: tip }));
    return;
  }

  const list = h('div', { class: 'dup-groups' });
  groups.forEach((g, gi) => list.appendChild(buildGroupCard(g, gi, activeTab)));
  host.appendChild(list);
}

function buildGroupCard(group, gi, kind) {
  const files = group.files || [];
  const selected = new Set();
  // 默认保留第一张（通常是最新的一张），其余勾选待清理；用户可自由改
  files.forEach((f, i) => { if (i > 0) selected.add(f.fullpath); });

  const card = h('div', { class: 'dup-group', dataset: { kind } });
  const titleText = kind === 'exact'
    ? `精确重复 · ${files.length} 张（文件内容完全一致）`
    : kind === 'near'
      ? `近似重复 · ${files.length} 张（最多相差 ${group.max_distance ?? 0} 位）`
      : `同提示词变体 · ${files.length} 张${group.seed_count >= 2 ? ` · ${group.seed_count} 个不同 seed` : ' · 同 seed 参数不同'}`;
  const countLabel = () => `移到回收站（已选 ${selected.size}）`;
  const delBtn = h('button', {
    class: 'button button-danger', disabled: selected.size === 0, text: countLabel(),
  });

  const updateBtn = () => { delBtn.textContent = countLabel(); delBtn.disabled = selected.size === 0; };

  delBtn.addEventListener('click', async () => {
    if (!selected.size) return;
    const keep = files.find((f) => !selected.has(f.fullpath));
    if (!await askConfirm(
      `把这组里勾选的 ${selected.size} 张移到回收站？${keep ? `\n保留：${keep.name}` : '\n注意：这一组所有图片都被勾选了。'}`,
      '整理重复图片', `移到回收站（${selected.size}）`)) return;
    try {
      const recycleDir = await getRecycleDirAsync();
      if (!recycleDir) throw new Error('回收站目录未初始化');
      const res = await moveFiles([...selected], recycleDir, { continueOnError: true, throwOnError: false });
      const errors = Array.isArray(res.errors) ? res.errors : [];
      showToast(errors.length ? `已移入回收站 ${res.moved || 0} 张，${errors.length} 张失败：${errors[0]}` : `已把这组 ${res.moved || 0} 张移到回收站`);
      await loadDuplicatesView();
    } catch (e) { showToast('整理失败：' + e.message); }
  });

  const head = h('div', { class: 'dup-group-head' },
    h('span', { class: 'dup-group-title', text: titleText }),
    h('span', { class: 'toolbar-spacer' }),
    h('button', { class: 'button', text: '改回默认（保留第一张）', on: { click: () => {
      selected.clear(); files.forEach((f, i) => { if (i > 0) selected.add(f.fullpath); });
      for (const cell of card.querySelectorAll('.dup-item')) {
        const cb = cell.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = selected.has(cell.dataset.fullpath);
        cell.classList.toggle('is-selected', selected.has(cell.dataset.fullpath));
      }
      updateBtn();
    } } }),
    delBtn);
  card.appendChild(head);

  const grid = h('div', { class: 'dup-grid' });
  for (const f of files) {
    const cb = h('input', {
      type: 'checkbox', checked: selected.has(f.fullpath), title: '勾选后点右上角移到回收站',
      on: { change: (e) => { if (e.target.checked) selected.add(f.fullpath); else selected.delete(f.fullpath); cell.classList.toggle('is-selected', e.target.checked); updateBtn(); } },
    });
    const cell = h('div', { class: `dup-item${selected.has(f.fullpath) ? ' is-selected' : ''}`, dataset: { fullpath: f.fullpath } },
      h('label', { class: 'dup-check' }, cb, h('span', { text: selected.has(f.fullpath) ? '将清理' : '保留' })),
      h('img', {
        class: 'dup-thumb', src: thumbnailUrl(f, 320), alt: f.name, loading: 'lazy', title: '点击放大预览',
        on: { click: () => previewFile(f, files) },
      }),
      h('div', { class: 'dup-name', text: f.name, title: f.fullpath }),
      h('div', { class: 'dup-meta', text: `${f.width || '?'}×${f.height || '?'} · ${fmtBytes(f.size)}${f.rating ? ` · ★${f.rating}` : ''}` }));
    // 标签文字随勾选状态更新
    cb.addEventListener('change', () => { cell.querySelector('.dup-check span').textContent = cb.checked ? '将清理' : '保留'; });
    grid.appendChild(cell);
  }
  card.appendChild(grid);
  return card;
}

function previewFile(file, siblings) {
  const idx = siblings.findIndex((x) => x.fullpath === file.fullpath);
  openCustomModal(`预览 — ${file.name}`, (box) => {
    box.appendChild(h('img', { src: thumbnailUrl(file, 1100), alt: file.name, style: 'max-width:100%;max-height:56vh;object-fit:contain;display:block;margin:0 auto 10px;border-radius:8px;' }));
    box.appendChild(h('div', { class: 'module-card-meta', text: `${file.width || '?'} × ${file.height || '?'} · ${fmtBytes(file.size)} · 同组第 ${idx + 1}/${siblings.length} 张` }));
    box.appendChild(h('div', { class: 'lora-formula', text: file.fullpath, style: 'margin-top:6px;word-break:break-all;' }));
  }, '关闭', true);
}