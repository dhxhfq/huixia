import { getDuplicates, scanDuplicates, getDuplicateStatus, getRecycleDirAsync, moveFiles, thumbnailUrl, ignoreDuplicateGroup, unignoreDuplicateGroup } from './api.js';
import { h, clear, infoTip } from './dom.js';
import { elements, askConfirm, showToast, STATUS_META } from './view.js';
import { openCustomModal } from './modal.js';
import { showContextMenu } from './context_menu.js';
import { state } from './state.js';

let hooks = {};
let threshold = 8;
let activeTab = 'exact';
let data = null;
let pollTimer = null;
let loading = false;
let autoScanStarted = false;
let showIgnored = false;
// 本次进入页面后的清理累计，只用于页面内反馈，不落库。
const session = { cleaned: 0, bytes: 0 };

const KIND_LABEL = { exact: '精确重复', near: '近似重复', variants: '同提示词变体' };

export function initDuplicatesModule(outerHooks) { hooks = outerHooks || {}; }

function fmtBytes(n) {
  if (!n) return '—';
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
}

function fmtDate(file) {
  const d = String(file.date || '');
  return d.length > 16 ? d.slice(0, 16) : d;
}

function folderName(file) {
  const folder = String(file.folder || '');
  const source = folder || String(file.fullpath || '').replace(/[\\/][^\\/]*$/, '');
  const parts = source.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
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

function rawGroups() {
  if (activeTab === 'exact') return data.exact || [];
  if (activeTab === 'near') return data.near || [];
  return data.variants || [];
}

function visibleGroups() {
  const list = rawGroups();
  return showIgnored ? list : list.filter((g) => !g.ignored);
}

function render(host) {
  clear(host);
  const tabBar = h('div', { class: 'snippet-cat-tabs tab-seg' });
  for (const t of tabsMeta()) {
    tabBar.appendChild(h('button', {
      class: `button${activeTab === t.id ? ' button-primary' : ''}`, text: t.label,
      on: { click: () => { activeTab = t.id; render(host); } },
    }));
  }

  const toolbar = h('div', { class: 'module-toolbar dup-tools' },
    infoTip('只做分组找出来，不自动删。选好要保留的图，其余统一移到回收站，需二次确认。'),
    h('span', { class: 'toolbar-spacer' }),
    h('label', { class: 'dup-threshold' }, '近似判定：',
      h('select', { class: 'button', on: { change: (e) => { threshold = Number(e.target.value) || 8; void loadDuplicatesView(); } } },
        h('option', { value: '4', text: '很接近（≤4 位）' }),
        h('option', { value: '6', text: '较接近（≤6 位）' }),
        h('option', { value: '8', text: '标准（≤8 位）' }))),
    h('button', { class: 'button', text: '↻ 刷新分组', on: { click: () => void loadDuplicatesView() } }),
    h('button', { class: 'button', text: '重新扫描哈希', on: { click: () => void startScan() } }));
  // 让阈值下拉默认选中当前值（dom.js 对 select 的 value 在 option 之前设置会失效，这里补一次）
  const sel = toolbar.querySelector('select');
  if (sel) sel.value = String(threshold);

  host.appendChild(h('div', { class: 'sticky-ops ops-inline dup-ops' }, tabBar, toolbar));
  host.appendChild(h('div', { id: 'dupScanHint', class: 'module-card-meta dup-scan-hint' }));
  host.appendChild(metaLine());

  const groups = visibleGroups();
  if (!groups.length) {
    const all = rawGroups();
    const tip = all.length && !showIgnored
      ? '这一页签的分组都已被忽略，可点「查看已忽略」恢复。'
      : activeTab === 'exact'
        ? '没有发现内容完全相同的重复文件。'
        : activeTab === 'near'
          ? '没有发现近似重复图片（可把上方阈值调宽到 6 或 8 再试）。'
          : '没有发现共用同一段正向提示词的变体（至少 2 张同提示词才会分组）。';
    host.appendChild(h('div', { class: 'empty-panel', text: tip }));
    return;
  }

  const list = h('div', { class: 'dup-groups' });
  groups.forEach((g) => list.appendChild(buildGroupCard(g, activeTab)));
  host.appendChild(list);
}

function metaLine() {
  const line = h('div', { class: 'module-card-meta dup-meta-line' },
    h('span', { text: `已计算缩略图哈希 ${data.indexed_hashes ?? 0} 张` }),
    infoTip('近似重复：画幅一致（宽高比相差 ≤3%）、dHash 差异 ≤ 阈值且 aHash 差异 ≤ 两倍阈值，组内任意两张都满足，不会把不相干的图串成一组；同提示词变体按正向提示词哈希分组，并统计不同 seed 数量。'));
  if (session.cleaned > 0) {
    line.appendChild(h('span', { class: 'dup-chip is-success', text: `本次已清理 ${session.cleaned} 张 · 释放 ${fmtBytes(session.bytes)}` }));
  }
  const ignored = Number(data.ignored_count || 0);
  if (ignored > 0) {
    line.appendChild(h('button', {
      class: `button dup-ignored-toggle${showIgnored ? ' button-primary' : ''}`,
      text: showIgnored ? `隐藏已忽略（${ignored} 组）` : `查看已忽略（${ignored} 组）`,
      on: { click: () => { showIgnored = !showIgnored; render(elements.duplicatesView); } },
    }));
  }
  return line;
}

/** 默认保留：只有精确重复默认保留最优一张；近似与变体必须人工挑，不做危险预选。 */
function applyDefaultKeep(kind, files, keep) {
  if (kind === 'exact' && files.length) keep.add(files[0].fullpath);
}

function evidenceText(group, kind) {
  if (kind === 'exact') return '文件内容完全一致';
  if (kind === 'near') return `组内最大相差 ${group.max_distance ?? 0} 位`;
  return Number(group.seed_count) >= 2 ? `${group.seed_count} 个不同 seed` : '同 seed，参数不同';
}

function buildGroupCard(group, kind) {
  const files = group.files || [];
  const keep = new Set();
  applyDefaultKeep(kind, files, keep);

  const pendingFiles = () => files.filter((f) => !keep.has(f.fullpath));
  const pendingBytes = () => pendingFiles().reduce((sum, f) => sum + (Number(f.size) || 0), 0);

  const card = h('div', { class: `dup-group${group.ignored ? ' is-ignored' : ''}`, dataset: { kind, signature: group.signature || '' } });
  const chipHost = h('div', { class: 'dup-chips' });
  const primaryBtn = h('button', { class: 'button dup-primary' });
  const moreBtn = h('button', {
    class: 'button dup-more', text: '⋯', 'aria-label': '更多操作',
    on: {
      click: (ev) => {
        const rect = ev.currentTarget.getBoundingClientRect();
        showContextMenu(rect.left, rect.bottom + 4, moreItems(), '重复分组操作');
      },
    },
  });

  const refresh = () => {
    for (const cell of card.querySelectorAll('.dup-card')) {
      const isKeep = keep.has(cell.dataset.fullpath);
      cell.classList.toggle('is-keep', isKeep);
      cell.classList.toggle('is-pending', !isKeep);
      const cb = cell.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = isKeep;
      const tag = cell.querySelector('.dup-state-tag');
      if (tag) tag.textContent = isKeep ? '保留' : '待清理';
    }

    const pending = pendingFiles();
    clear(chipHost);
    chipHost.appendChild(h('span', { class: 'dup-chip', text: evidenceText(group, kind) }));
    if (kind === 'near' && group.loose) {
      chipHost.appendChild(h('span', { class: 'dup-chip is-warn', text: '规模过大，未做严格校验' }));
    }
    if (group.ignored) chipHost.appendChild(h('span', { class: 'dup-chip is-muted', text: '已忽略' }));
    if (pending.length) chipHost.appendChild(h('span', { class: 'dup-chip is-accent', text: `可释放 ${fmtBytes(pendingBytes())}` }));

    if (!keep.size) { primaryBtn.textContent = '先选一张保留'; primaryBtn.disabled = true; }
    else if (!pending.length) { primaryBtn.textContent = '全部保留'; primaryBtn.disabled = true; }
    else { primaryBtn.textContent = `清理其余 ${pending.length} 张`; primaryBtn.disabled = false; }
  };

  const moreItems = () => {
    const items = [
      {
        label: '恢复默认保留',
        hint: kind === 'exact' ? '保留最优一张' : '清空保留选择',
        action: () => { keep.clear(); applyDefaultKeep(kind, files, keep); refresh(); },
      },
      {
        label: '全部保留',
        hint: '这组不做清理',
        action: () => { files.forEach((f) => keep.add(f.fullpath)); refresh(); },
      },
      { separator: true },
    ];
    const paths = files.map((f) => f.fullpath);
    if (group.ignored) {
      items.push({
        label: '取消忽略',
        action: async () => {
          await unignoreDuplicateGroup(paths);
          showToast('已恢复显示这组');
          await loadDuplicatesView();
        },
      });
    } else {
      items.push({
        label: '忽略这组',
        hint: '误报不再提示',
        action: async () => {
          await ignoreDuplicateGroup(paths, kind);
          showToast('已忽略这组，可在「查看已忽略」里恢复');
          await loadDuplicatesView();
        },
      });
    }
    return items;
  };

  primaryBtn.addEventListener('click', async () => {
    const pending = pendingFiles();
    if (!pending.length || !keep.size) return;
    const kept = files.filter((f) => keep.has(f.fullpath));
    const keptNames = kept.slice(0, 3).map((f) => f.name).join('、') + (kept.length > 3 ? ` 等 ${kept.length} 张` : '');
    const bytes = pendingBytes();
    if (!await askConfirm(
      `把这组里未保留的 ${pending.length} 张移到回收站？\n保留：${keptNames}\n可释放 ${fmtBytes(bytes)}`,
      '整理重复图片', `移到回收站（${pending.length}）`)) return;
    try {
      const recycleDir = await getRecycleDirAsync();
      if (!recycleDir) throw new Error('回收站目录未初始化');
      const res = await moveFiles(pending.map((f) => f.fullpath), recycleDir, { continueOnError: true, throwOnError: false });
      const errors = Array.isArray(res.errors) ? res.errors : [];
      const moved = Number(res.moved || 0);
      if (!errors.length) { session.cleaned += moved; session.bytes += bytes; }
      showToast(errors.length ? `已移入回收站 ${moved} 张，${errors.length} 张失败：${errors[0]}` : `已把这组 ${moved} 张移到回收站`);
      await loadDuplicatesView();
    } catch (e) { showToast('整理失败：' + e.message); }
  });

  const head = h('div', { class: 'dup-group-head' },
    h('div', { class: 'dup-group-title' },
      h('span', { class: `dup-kind is-${kind}`, text: KIND_LABEL[kind] }),
      h('span', { class: 'dup-count', text: `${files.length} 张` })),
    chipHost,
    h('span', { class: 'toolbar-spacer' }),
    primaryBtn,
    moreBtn);
  card.appendChild(head);

  const grid = h('div', { class: 'dup-grid' });
  files.forEach((f, idx) => grid.appendChild(buildCard(f, idx, kind)));
  card.appendChild(grid);

  refresh();
  return card;

  function buildCard(f, idx, cardKind) {
    const isKeep = keep.has(f.fullpath);
    const cb = h('input', {
      type: 'checkbox', checked: isKeep, 'aria-label': `保留 ${f.name}`,
      on: { change: (e) => { if (e.target.checked) keep.add(f.fullpath); else keep.delete(f.fullpath); refresh(); } },
    });
    const facts = h('div', { class: 'dup-card-facts' });
    if (cardKind === 'near') facts.appendChild(h('span', { class: 'dup-fact', text: idx === 0 ? '基准图' : `相差 ${Number(f.distance || 0)} 位` }));
    if (cardKind === 'variants' && f.seed) facts.appendChild(h('span', { class: 'dup-fact', text: `seed ${f.seed}` }));
    if (cardKind !== 'exact' && f.in_exact) facts.appendChild(h('span', { class: 'dup-fact is-muted', text: '已在精确重复' }));

    const badges = h('div', { class: 'dup-card-badges' });
    const status = Number(f.status || 0);
    if (status > 0 && STATUS_META[status]) {
      badges.appendChild(h('span', { class: 'dup-badge', style: `--badge-color:${STATUS_META[status].color}`, text: STATUS_META[status].short || STATUS_META[status].label }));
    }
    if (f.favorite) badges.appendChild(h('span', { class: 'dup-badge is-fav', text: '收藏' }));
    if (Number(f.rating) > 0) badges.appendChild(h('span', { class: 'dup-badge', text: `★${f.rating}` }));

    return h('div', {
      class: `module-card lift-card dup-card ${isKeep ? 'is-keep' : 'is-pending'}`,
      dataset: { fullpath: f.fullpath },
    },
      h('label', { class: 'dup-card-check' }, cb),
      h('div', { class: 'module-card-cover-wrap dup-card-cover' },
        h('img', {
          class: 'module-card-cover dup-card-img', src: thumbnailUrl(f, 360), alt: f.name, loading: 'lazy',
          title: '点击放大预览（同组可左右切换）',
          on: { click: () => previewFiles(files, idx) },
        }),
        badges,
        facts,
        h('span', { class: 'dup-state-tag', text: isKeep ? '保留' : '待清理' })),
      h('div', { class: 'module-card-body dup-card-body' },
        h('div', { class: 'dup-card-name', text: f.name, title: f.fullpath }),
        h('div', { class: 'module-card-meta', text: `${f.width || '?'}×${f.height || '?'} · ${fmtBytes(f.size)}` }),
        h('div', { class: 'module-card-meta', text: [fmtDate(f), folderName(f)].filter(Boolean).join(' · ') || '—' }),
        h('div', { class: 'module-card-actions dup-card-actions' },
          h('button', {
            class: 'button', text: '只留这张',
            on: { click: () => { keep.clear(); keep.add(f.fullpath); refresh(); } },
          }),
          h('button', {
            class: 'button', text: '对比',
            on: { click: () => void compareWith(f, files) },
          }))));
  }
}

async function compareWith(file, files) {
  if (files.length < 2) { showToast('这组只有一张图，无法对比'); return; }
  const base = files[0].fullpath === file.fullpath ? files[1] : files[0];
  try {
    const { openCompareDialog } = await import('./compare.js');
    await openCompareDialog([base, file], { pool: files });
  } catch (e) { showToast('打开对比失败：' + e.message); }
}

function previewFiles(files, startIdx) {
  if (!files.length) return;
  let idx = startIdx;
  const img = h('img', { class: 'dup-preview-img' });
  const meta = h('div', { class: 'module-card-meta' });
  const pathEl = h('div', { class: 'lora-formula dup-preview-path' });
  const counter = h('span', { class: 'module-card-meta' });
  const prev = h('button', { class: 'button', text: '‹ 上一张', on: { click: () => step(-1) } });
  const next = h('button', { class: 'button', text: '下一张 ›', on: { click: () => step(1) } });
  const paint = () => {
    const f = files[idx];
    img.src = thumbnailUrl(f, 1100);
    img.alt = f.name;
    meta.textContent = `${f.name} · ${f.width || '?'} × ${f.height || '?'} · ${fmtBytes(f.size)}${f.date ? ` · ${fmtDate(f)}` : ''}`;
    pathEl.textContent = f.fullpath;
    counter.textContent = `同组第 ${idx + 1} / ${files.length} 张`;
    prev.disabled = files.length < 2;
    next.disabled = files.length < 2;
  };
  const step = (delta) => { idx = (idx + delta + files.length) % files.length; paint(); };

  const box = h('div', { class: 'dup-preview' }, img, meta, pathEl,
    h('div', { class: 'dup-preview-nav' }, prev, counter, next));
  paint();
  openCustomModal(`预览 · 同组 ${files.length} 张`, (body) => body.appendChild(box), '关闭', true);
}
