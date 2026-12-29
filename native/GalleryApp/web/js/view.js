import { h, clear } from './dom.js';

const ids = [
  'stat', 'q', 'scope', 'tagType', 'tagValue', 'tagOp', 'addTagFilterBtn', 'grid', 'err', 'lightbox',
  'lbImg', 'lbTitle', 'lbPath', 'lbPos', 'lbNeg', 'lbParams', 'toast', 'searchBtn', 'clearBtn', 'refreshBtn',
  'lbStage', 'lbZoomBar', 'lbZoomLabel', 'zoomOutBtn', 'zoomInBtn', 'zoomFitBtn', 'zoomActualBtn',
  'prevBtn', 'nextBtn', 'copyPosBtn', 'copyAllBtn', 'openBtn', 'folderBtn', 'recycleCount',
  'recycleTitleTip', 'statusHintBar', 'statusHintText', 'statusHintSwatch', 'albumActions', 'recycleActions', 'toRecycleBtn', 'restoreBtn', 'purgeBtn', 'favBtn', 'loraType',
  'favImageBtn', 'groupBtn', 'groupBySelect', 'confirmDialog', 'confirmTitle', 'confirmMessage', 'confirmCancelBtn',
  'confirmOkBtn', 'batchBtn', 'batchBar', 'batchStat', 'selectAllBtn', 'clearSelectionBtn', 'batchAlbumActions',
  'batchRecycleActions', 'batchRecycleBtn', 'batchRestoreBtn', 'batchPurgeBtn', 'batchBackBtn', 'backBtn',
  'drillBackBtn', 'filterPanel', 'filterToggleBtn', 'activeChips', 'sortSelect', 'dateFrom', 'dateTo', 'minRes',
  'thumbSizeRange', 'ratingChips', 'statusFilterBar', 'statusFilterChips', 'viewTitle', 'viewModeBtn', 'listWrap', 'pagerInfo', 'loadMoreBtn',
  'pagerBar', 'hoverStatusBar', 'albumView', 'lorasView', 'recipesView', 'analyticsView', 'folderTree', 'collectionList',
  'assetInspectorHost', 'compareModal', 'compareModalBox', 'shortcutsModal', 'shortcutsBody',
  'shortcutsCloseBtn', 'saveRecipeBtn', 'remixBtn', 'copyWorkflowBtn', 'exportWorkflowBtn', 'cleanExportBtn',
  'findSimilarClusterBtn', 'compareCurrentBtn', 'viewWorkflowNodesBtn', 'batchFavAddBtn', 'batchFavRemoveBtn', 'batchStatusBtn', 'batchTagBtn', 'batchCollectionBtn',
  'batchCompareBtn', 'batchExportBtn', 'workspaceContent',
  'refineBtn', 'lbLineage', 'refineBadge', 'duplicatesView', 'refineView', 'smartAlbumList', 'saveSmartBtn', 'batchRefineBtn',
];

export const elements = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)]));

// 工作流状态只保留 3 档，每档对应一个明确的下一步处理方式（随功能完善再扩展，不提前堆状态）
// action：短标签（侧栏 / 右键菜单），hint：完整处理说明（状态提示条 / 检查器 / 悬停提示）
export const STATUS_META = [
  { id: 0, label: '无状态', color: '', short: '无状态', action: '清除标记', hint: '还没有标记工作流状态' },
  { id: 1, label: '精选通过', color: '#1f9d55', short: '精选', action: '定稿留用', hint: '定稿留用：收藏 / 加入虚拟相册 / 双图对比 / 导出工作流或干净副本' },
  { id: 2, label: '淘汰', color: '#d64545', short: '淘汰', action: '移入回收站', hint: '移到回收站清理，不再保留（右键「移到回收站」或批量删除，需二次确认）' },
  { id: 3, label: '待精修', color: '#2b7de9', short: '待精修', action: '去细化', hint: '用 ComfyUI 细化 / 放大：灯箱底部「细化 / 放大」或右键「ComfyUI 细化…」，结果回流后再定' },
];

export const statusLabel = (id) => STATUS_META[Number(id)]?.label || '无状态';
export const statusShort = (id) => STATUS_META[Number(id)]?.short || statusLabel(id);
export const statusHint = (id) => STATUS_META[Number(id)]?.hint || '';

// 状态提示条：仅当恰好筛选了某一个状态时显示该状态对应的处理方式
export function updateStatusHintBar(statuses, visible = true) {
  const bar = elements.statusHintBar;
  if (!bar) return;
  const one = visible && Array.isArray(statuses) && statuses.length === 1 ? STATUS_META[Number(statuses[0])] : null;
  if (!one || one.id === 0) { bar.hidden = true; return; }
  if (elements.statusHintSwatch) elements.statusHintSwatch.style.background = one.color;
  if (elements.statusHintText) elements.statusHintText.textContent = `${one.label} · 处理方式：${one.hint}`;
  bar.hidden = false;
}

const FOCUSABLE_SELECTOR = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

export function trapFocus(container, event) {
  if (event.key !== 'Tab' || !container) return;
  const focusable = [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter((el) => !el.hidden && el.getClientRects().length > 0);
  if (!focusable.length) { event.preventDefault(); return; }
  const first = focusable[0];
  const last = focusable.at(-1);
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !container.contains(active))) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && (active === last || !container.contains(active))) { event.preventDefault(); first.focus(); }
}

function formatBytes(bytes) {
  if (!bytes) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function createCard(file, index, onOpen, getThumbnailUrl, options = {}) {
  const selected = Boolean(options.selectedPaths?.has(file.fullpath));
  const card = h('button', {
    type: 'button',
    class: `image-card${options.selectable ? ' selectable' : ''}${selected ? ' is-selected' : ''}`,
    dataset: { fullpath: file.fullpath },
    'aria-label': options.selectable ? `选择图片：${file.name}` : `查看图片：${file.name}`,
    on: { click: (ev) => onOpen(index, ev) },
  });
  if (options.selectable) card.setAttribute('aria-pressed', String(selected));

  const img = h('img', { src: getThumbnailUrl(file), alt: file.name, loading: 'lazy' });
  card.appendChild(img);

  // 状态直接做成醒目的彩色角标（悬停/聚焦显示对应处理方式），不再只靠细色条和小字
  const badges = h('div', { class: 'card-badges' });
  const leftBadges = h('div', { class: 'card-badges-left' });
  if (file.status > 0 && STATUS_META[file.status]) {
    const meta = STATUS_META[file.status];
    leftBadges.appendChild(h('span', {
      class: 'card-status-badge', style: `background:${meta.color}`,
      title: `${meta.label}：${meta.hint}`, text: meta.label,
    }));
  }
  if (file.rating > 0) leftBadges.appendChild(h('span', { class: 'card-badge', text: `★${file.rating}` }));
  badges.appendChild(leftBadges);
  badges.appendChild(file.favorite ? h('span', { class: 'card-badge fav', title: '已收藏', text: '♥' }) : h('span'));
  card.appendChild(badges);

  const meta = h('div', { class: 'image-card-meta' });
  meta.appendChild(h('div', { class: 'image-card-name', text: file.name, title: file.name }));
  const dimText = file.width > 0 ? `${file.width}×${file.height}` : (file.size > 0 ? formatBytes(file.size) : '');
  if (dimText) meta.appendChild(h('div', { class: 'image-card-size', text: dimText, style: 'font-size:12px;color:var(--muted);margin-top:2px;' }));
  card.appendChild(meta);

  card.addEventListener('mouseenter', () => {
    if (!elements.hoverStatusBar) return;
    const mp = file.width && file.height ? (file.width * file.height / 1000000).toFixed(2) + ' MP' : '';
    const parts = [file.width ? `${file.width} × ${file.height}` : '', mp, formatBytes(file.size), file.rating ? `评分 ${file.rating}★` : '未评分', file.status > 0 ? `${statusLabel(file.status)}（${statusHint(file.status)}）` : ''];
    elements.hoverStatusBar.textContent = parts.filter(Boolean).join('   ·   ');
    elements.hoverStatusBar.hidden = false;
  });
  card.addEventListener('mouseleave', () => { if (elements.hoverStatusBar) elements.hoverStatusBar.hidden = true; });
  return card;
}

export function renderGrid(files, onOpen, getThumbnailUrl, options = {}) {
  const grid = elements.grid;
  clear(grid);
  if (elements.listWrap) elements.listWrap.hidden = true;
  if (!grid) return;
  if (elements.pagerBar) elements.pagerBar.hidden = false;
  if (!files.length) {
    grid.appendChild(h('div', { class: 'empty-state', text: options.emptyText || '没有找到符合条件的图片（可点击顶部「清空条件」重置）' }));
    return;
  }
  const frag = document.createDocumentFragment();
  files.forEach((file, index) => frag.appendChild(createCard(file, index, onOpen, getThumbnailUrl, options)));
  grid.appendChild(frag);
}

export function renderListTable(files, onOpen, options = {}) {
  const wrap = elements.listWrap;
  if (!wrap) return;
  clear(wrap);
  if (elements.grid) elements.grid.replaceChildren();
  wrap.hidden = false;
  if (elements.pagerBar) elements.pagerBar.hidden = false;
  if (!files.length) {
    wrap.appendChild(h('div', { class: 'empty-state', text: options.emptyText || '没有找到符合条件的图片' }));
    return;
  }
  const thead = h('thead', null, h('tr', null,
    h('th', { text: '选' }), h('th', { text: '预览' }), h('th', { text: '文件名' }), h('th', { text: '分辨率' }),
    h('th', { text: '大小' }), h('th', { text: '评分' }), h('th', { text: '状态' }), h('th', { text: '标签' }), h('th', { text: '修改日期' })));
  const tbody = h('tbody');
  files.forEach((file, index) => {
    const selected = Boolean(options.selectedPaths?.has(file.fullpath));
    const tr = h('tr', { dataset: { fullpath: file.fullpath }, class: selected ? 'is-selected' : '', on: { click: (ev) => onOpen(index, ev) } },
      h('td', null, h('input', { type: 'checkbox', checked: selected, on: { click: (ev) => { ev.stopPropagation(); onOpen(index, ev); } } })),
      h('td', null, h('img', { class: 'thumb-mini', src: options.thumbnailUrl ? options.thumbnailUrl(file, 96) : file.thumb || '', alt: '', loading: 'lazy' })),
      h('td', { title: file.fullpath }, h('div', { class: 'cell-ellipsis', text: file.name })),
      h('td', { text: file.width ? `${file.width}×${file.height}` : '—' }),
      h('td', { text: formatBytes(file.size) }),
      h('td', { text: file.rating ? '★'.repeat(file.rating) : '—' }),
      h('td', null, file.status > 0 ? h('span', null, h('span', { class: 'status-swatch', style: `background:${STATUS_META[file.status].color}` }), statusLabel(file.status)) : '—'),
      h('td', { title: (file.user_tags || []).join(', ') }, h('div', { class: 'cell-ellipsis', text: (file.user_tags || []).slice(0, 3).join('、') || '—' })),
      h('td', { text: (file.date || '').slice(0, 16) }));
    tbody.appendChild(tr);
  });
  wrap.appendChild(h('table', { class: 'asset-table' }, thead, tbody));
}

export function updateCardFavorite(fullpath, active) {
  const grid = elements.grid;
  if (!grid) return;
  const target = String(fullpath || '').toLowerCase();
  if (!target) return;
  for (const card of grid.querySelectorAll('.image-card')) {
    if (String(card.dataset.fullpath || '').toLowerCase() !== target) continue;
    const badges = card.querySelector('.card-badges');
    if (!badges) continue;
    const existing = badges.querySelector('.card-badge.fav');
    if (active && !existing) badges.appendChild(h('span', { class: 'card-badge fav', text: '♥' }));
    else if (!active && existing) existing.remove();
  }
}

export function updateSelection(selectedPaths) {
  for (const card of elements.grid?.querySelectorAll('.image-card') || []) {
    const selected = Boolean(selectedPaths?.has(card.dataset.fullpath));
    card.classList.toggle('is-selected', selected);
    card.setAttribute('aria-pressed', String(selected));
  }
  for (const tr of elements.listWrap?.querySelectorAll('tr[data-fullpath]') || []) {
    const selected = Boolean(selectedPaths?.has(tr.dataset.fullpath));
    tr.classList.toggle('is-selected', selected);
    const cb = tr.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = selected;
  }
}

export function renderGroupedGrid(groups, onOpen, getThumbnailUrl, options = {}) {
  const grid = elements.grid;
  clear(grid);
  if (elements.listWrap) elements.listWrap.hidden = true;
  if (!grid) return;
  if (elements.pagerBar) elements.pagerBar.hidden = true;
  const total = groups.reduce((sum, g) => sum + (g.total ?? g.files.length), 0);
  if (!total) { grid.appendChild(h('div', { class: 'empty-state', text: '没有找到图片' })); return; }
  const frag = document.createDocumentFragment();
  let offset = 0;
  for (const group of groups) {
    const heading = h('div', { class: 'lora-group-heading' });
    heading.appendChild(h('span', { text: group.title }));
    heading.appendChild(h('span', { text: ` ${group.total ?? group.files.length} 张`, style: 'font-weight:normal;font-size:13px;margin-left:8px;color:var(--muted);' }));
    if (group.hash && group.filter_mode && group.filter_mode !== 'lora') {
      heading.appendChild(h('button', {
        class: 'button', style: 'margin-left:10px;font-size:12px;padding:2px 8px;', text: '只看这组',
        on: { click: (e) => { e.stopPropagation(); if (options.onClusterSelect) options.onClusterSelect(group); } },
      }));
    }
    frag.appendChild(heading);
    group.files.forEach((file) => {
      const idx = options.resolveIndex ? options.resolveIndex(file.fullpath) : offset;
      frag.appendChild(createCard(file, idx, onOpen, getThumbnailUrl, options));
      offset++;
    });
  }
  grid.appendChild(frag);
}

function addOption(select, label, value) {
  if (select) select.appendChild(h('option', { text: label, value }));
}

export function renderTagTypes(tags, failed = false) {
  if (!elements.tagType) return;
  clear(elements.tagType);
  const types = [];
  const seen = new Set();
  for (const tag of tags) { if (!seen.has(tag.type)) { seen.add(tag.type); types.push(tag); } }
  addOption(elements.tagType, '标签类型', '');
  for (const tag of types) addOption(elements.tagType, tag.typeLabel, tag.type);
  renderTagValues([], '');
}

export function renderTagValues(tags, selectedType) {
  if (!elements.tagValue) return;
  clear(elements.tagValue);
  addOption(elements.tagValue, selectedType ? '选择标签值' : '先选标签类型', '');
  const values = (tags || []).filter((tag) => tag.type === selectedType);
  for (const tag of values) addOption(elements.tagValue, `${tag.name}（${tag.count}）`, String(tag.id));
  elements.tagValue.disabled = !selectedType || !values.length;
}

export function renderLoraTypes(tags, failed = false) {
  if (!elements.loraType) return;
  clear(elements.loraType);
  const loras = tags.filter((tag) => tag.type === 'lora' && Number(tag.count) > 0);
  addOption(elements.loraType, loras.length ? '全部 LoRA（快速分类）' : (failed ? 'LoRA 暂不可用' : '暂无 LoRA'), '');
  for (const lora of loras) addOption(elements.loraType, `${lora.name}（${lora.count}）`, String(lora.id));
  elements.loraType.disabled = !loras.length;
}

export function setFavoriteOnly(active) {
  if (elements.favBtn) { elements.favBtn.setAttribute('aria-pressed', String(active)); elements.favBtn.textContent = active ? '♥ 只看收藏' : '♥ 收藏'; }
}
export function setGroupByLora(active) {
  if (elements.groupBtn) { elements.groupBtn.setAttribute('aria-pressed', String(active)); elements.groupBtn.textContent = active ? '退出分组' : '按 LoRA 分组'; }
  if (elements.groupBySelect) elements.groupBySelect.value = active ? 'lora' : '';
}
export function setFavoriteButton(active) {
  elements.favImageBtn.setAttribute('aria-pressed', String(active));
  elements.favImageBtn.textContent = active ? '♥ 已收藏' : '♥ 收藏';
}
export function showError(message) { elements.err.textContent = message; elements.err.hidden = false; }
export function clearError() { elements.err.hidden = true; elements.err.textContent = ''; }
export function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = window.setTimeout(() => { elements.toast.hidden = true; }, 2600);
}

let previousFocus = null;
let savedScrollY = 0;

export function showLightbox(file, source, mode = 'album') {
  const isOpening = elements.lightbox.hidden;
  if (isOpening) {
    previousFocus = document.activeElement;
    savedScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
  }
  elements.backBtn.textContent = mode === 'recycle' ? '← 返回回收站' : '← 返回上一级';
  elements.lbTitle.textContent = file.name;
  elements.lbPath.textContent = file.fullpath;
  elements.lbImg.src = source;
  elements.lbImg.alt = file.name;
  elements.lbPos.textContent = '正在加载…';
  elements.lbNeg.textContent = '—';
  elements.lbParams.replaceChildren();
  elements.lightbox.hidden = false;
  if (isOpening) elements.lightbox.focus();
}

export function hideLightbox() {
  if (!elements.lightbox || elements.lightbox.hidden) return;
  elements.lightbox.hidden = true;
  elements.lbImg.removeAttribute('src');
  elements.lbImg.style.transform = '';
  elements.lbStage?.classList.remove('can-pan', 'is-dragging');
  if (typeof window !== 'undefined') window.scrollTo(0, savedScrollY);
  const target = previousFocus;
  previousFocus = null;
  if (target?.isConnected && typeof target.focus === 'function') target.focus();
}

export function renderMetadata(metadata) {
  elements.lbPos.textContent = metadata.positive;
  elements.lbNeg.textContent = metadata.negative;
  clear(elements.lbParams);
  elements.lbParams.classList.add('detail-body-mono');
  const list = h('dl', { class: 'parameter-list' });
  for (const [key, value] of metadata.parameterPairs) {
    if (!value) { list.appendChild(h('div', { text: key })); continue; }
    list.append(h('dt', { text: key }), h('dd', { text: value }));
  }
  elements.lbParams.appendChild(list);
}

export function setLoading(isLoading) {
  elements.refreshBtn.disabled = isLoading;
  elements.refreshBtn.textContent = isLoading ? '同步中…' : '同步新图';
}

export function renderScopeOptions(dirs) {
  const select = elements.scope;
  if (!select) return;
  const current = select.value || 'all';
  clear(select);
  addOption(select, '全部目录', 'all');
  for (const dir of dirs) {
    const parts = String(dir).replace(/[\\/]+$/, '').split(/[\\/]/);
    const name = parts[parts.length - 1] || dir;
    const opt = h('option', { text: name, value: `dir:${dir}` });
    opt.title = dir;
    select.appendChild(opt);
  }
  const exists = Array.from(select.children).some((opt) => opt.value === current);
  select.value = exists ? current : 'all';
}

export function setMode(mode) {
  const isRecycle = mode === 'recycle';
  if (elements.recycleTitleTip) elements.recycleTitleTip.hidden = !isRecycle;
  if (elements.albumActions) elements.albumActions.hidden = isRecycle;
  if (elements.recycleActions) elements.recycleActions.hidden = !isRecycle;
  if (elements.batchBar) elements.batchBar.classList.toggle('is-recycle-dock', isRecycle);
}

export function setRecycleCount(count) { if (elements.recycleCount) elements.recycleCount.textContent = String(count); }

export function setBatchMode(active, mode = 'album') {
  elements.batchBtn.setAttribute('aria-pressed', String(active));
  elements.batchBtn.textContent = active ? '退出批量' : '批量选择';
  elements.batchBar.hidden = !active;
  elements.batchBar.classList.toggle('is-recycle-dock', mode === 'recycle');
  elements.batchAlbumActions.hidden = mode === 'recycle';
  elements.batchRecycleActions.hidden = mode !== 'recycle';
  if (elements.batchBackBtn) elements.batchBackBtn.hidden = mode === 'recycle';
}

export function setBatchSelection(count, total, busy = false, loadedCount = total) {
  elements.batchStat.textContent = `已选 ${count} 张`;
  elements.batchStat.title = `当前已加载 ${loadedCount} 张`;
  const none = count === 0;
  elements.batchRecycleBtn.disabled = busy || none;
  elements.batchRestoreBtn.disabled = busy || none;
  elements.batchPurgeBtn.disabled = busy || none;
  for (const btn of [elements.batchFavAddBtn, elements.batchFavRemoveBtn, elements.batchStatusBtn, elements.batchTagBtn, elements.batchCollectionBtn, elements.batchExportBtn, elements.batchRefineBtn]) {
    if (btn) btn.disabled = busy || none;
  }
  if (elements.batchCompareBtn) elements.batchCompareBtn.disabled = busy || count !== 2;
  elements.batchRecycleBtn.textContent = count ? `移到回收站（${count}）` : '移到回收站';
  elements.batchRestoreBtn.textContent = '恢复选中';
  elements.batchPurgeBtn.textContent = '删除选中';
  elements.selectAllBtn.textContent = count > 0 && count >= loadedCount ? '已全部选中' : '全部选中';
  elements.selectAllBtn.disabled = busy || loadedCount === 0 || count >= loadedCount;
  elements.clearSelectionBtn.disabled = busy;
  elements.batchBackBtn.disabled = busy;
}

let confirmResolve = null;
function closeConfirm(result) {
  if (!confirmResolve) return;
  const resolve = confirmResolve;
  confirmResolve = null;
  elements.confirmDialog.hidden = true;
  resolve(result);
}

export function askConfirm(message, title = '确认操作', okLabel = '确定') {
  if (confirmResolve) closeConfirm(false);
  elements.confirmTitle.textContent = title;
  elements.confirmMessage.textContent = message;
  elements.confirmOkBtn.textContent = okLabel;
  elements.confirmOkBtn.disabled = false;
  elements.confirmCancelBtn.disabled = false;
  elements.confirmDialog.hidden = false;
  elements.confirmOkBtn.focus();
  return new Promise((resolve) => { confirmResolve = resolve; });
}

export function initConfirm() {
  elements.confirmCancelBtn.addEventListener('click', () => closeConfirm(false));
  elements.confirmOkBtn.addEventListener('click', () => closeConfirm(true));
  elements.confirmDialog.addEventListener('click', (event) => { if (event.target === elements.confirmDialog) closeConfirm(false); });
  document.addEventListener('keydown', (event) => {
    if (elements.confirmDialog.hidden) return;
    if (event.key === 'Escape') { event.preventDefault(); closeConfirm(false); }
    if (event.key === 'Tab') trapFocus(elements.confirmDialog, event);
  });
}
