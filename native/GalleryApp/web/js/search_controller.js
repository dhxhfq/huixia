import { listRecycleFiles, searchAdvanced, getGroupedSearch, thumbnailUrl } from './api.js';
import { PAGE_SIZE, state } from './state.js';
import { clearError, elements, renderGrid, renderGroupedGrid, renderListTable, renderTagValues, setFavoriteOnly, showError, showToast, statusLabel, updateStatusHintBar } from './view.js';
import { h, clear } from './dom.js';

let requestSeq = 0;
let hooks = { handleCardClick: () => {}, updateBatchUI: () => {} };
let indexMap = new Map();
const expandedBatch = () => ({ selectable: state.batchMode, selectedPaths: state.selectedPaths, resolveIndex: (p) => indexMap.get(p) ?? 0 });

export function initSearchController(outerHooks) {
  hooks = { ...hooks, ...outerHooks };
}

export function getScopeFolderPaths() {
  const scope = elements.scope?.value || 'all';
  if (scope === 'all') return [...state.boundDirs];
  if (scope.startsWith('dir:')) return [scope.slice(4)];
  return [...state.boundDirs];
}

export function buildQueryBody(offset = 0) {
  const andTags = new Set(state.tagChips.filter((c) => c.mode === 'and').map((c) => c.id));
  if (state.loraFilterId) andTags.add(Number(state.loraFilterId));
  const notTags = new Set(state.tagChips.filter((c) => c.mode === 'not').map((c) => c.id));
  return {
    keyword: elements.q?.value?.trim() || '',
    folder_paths: getScopeFolderPaths(),
    folder: state.folder || '',
    lora_name: state.loraNameFilter || '',
    collection_id: state.collectionId || null,
    and_tags: [...andTags],
    not_tags: [...notTags],
    statuses: state.statuses || [],
    ratings: state.ratings || [],
    date_from: elements.dateFrom?.value || '',
    date_to: elements.dateTo?.value || '',
    min_pixels: Number(elements.minRes?.value || 0),
    favorite_only: Boolean(state.favoriteOnly || state.view === 'favorite'),
    sort: elements.sortSelect?.value || state.sort || 'newest',
    arch_hash: state.archHashFilter || '',
    prompt_hash: state.promptHashFilter || '',
    offset,
    limit: PAGE_SIZE,
  };
}

function thumbFn(file) {
  const sz = Math.min(512, Math.max(180, Math.round((state.thumbSize || 210) * 1.3)));
  return thumbnailUrl(file, sz);
}

export function renderLoadedFiles() {
  if (elements.grid) elements.grid.style.setProperty('--thumb-w', `${state.thumbSize || 210}px`);
  const noBoundDirs = state.mode !== 'recycle' && state.view === 'album' && !(state.boundDirs || []).length;
  const emptyText = noBoundDirs ? '还没有绑定扫描目录，请点左下角「设置」添加存放 PNG 的目录' : '';
  if (state.viewMode === 'list' && !state.groups && state.mode !== 'recycle') {
    renderListTable(state.files, hooks.handleCardClick, { ...expandedBatch(), thumbnailUrl: thumbFn, emptyText });
    hooks.updateBatchUI();
    renderChips();
    return;
  }
  const opts = { ...expandedBatch(), resolveIndex: (p) => indexMap.get(p) ?? 0, onClusterSelect: onClusterOnly, emptyText };
  if (state.groups) renderGroupedGrid(state.groups, hooks.handleCardClick, thumbFn, opts);
  else renderGrid(state.files, hooks.handleCardClick, thumbFn, opts);
  hooks.updateBatchUI();
  renderChips();
}

function onClusterOnly(group) {
  state.groupBy = '';
  if (elements.groupBySelect) elements.groupBySelect.value = '';
  if (group.filter_mode === 'arch') state.archHashFilter = group.hash;
  else if (group.filter_mode === 'prompt') state.promptHashFilter = group.hash;
  void loadImages();
}

function rebuildIndexMap() {
  indexMap = new Map();
  state.files.forEach((f, i) => { if (!indexMap.has(f.fullpath)) indexMap.set(f.fullpath, i); });
}

export function updatePagerUI() {
  if (elements.pagerInfo) elements.pagerInfo.textContent = `已显示 ${state.files.length} / 共 ${state.total} 张`;
  if (elements.loadMoreBtn) {
    elements.loadMoreBtn.hidden = !state.hasMore || state.mode === 'recycle' || Boolean(state.groups);
    elements.loadMoreBtn.disabled = false;
  }
  rebuildIndexMap();
}

export async function loadImages({ append = false } = {}) {
  if (append && state.mode === 'recycle') return;
  const reqId = ++requestSeq;
  updateStatusHintBar(state.statuses, state.mode !== 'recycle');
  if (!append) { clearError(); if (elements.stat) elements.stat.textContent = '正在加载…'; }
  try {
    if (state.mode === 'recycle') {
      const files = await listRecycleFiles();
      if (reqId !== requestSeq) return;
      state.files = files; state.total = files.length; state.hasMore = false; state.groups = null;
      if (elements.stat) elements.stat.textContent = `共 ${files.length} 张（回收站）`;
      renderLoadedFiles(); updatePagerUI();
      return;
    }
    const body = buildQueryBody(append ? state.files.length : 0);
    if (state.groupBy) {
      const res = await getGroupedSearch(body, state.groupBy);
      if (reqId !== requestSeq) return;
      state.groups = res.groups || [];
      const unique = new Map();
      for (const g of state.groups) for (const f of g.files) unique.set(f.fullpath, f);
      state.files = [...unique.values()];
      state.total = state.files.length; state.hasMore = false;
      if (elements.stat) elements.stat.textContent = `${state.groups.length} 组 · 共 ${state.total} 张`;
      renderLoadedFiles(); updatePagerUI();
      return;
    }
    const res = await searchAdvanced(body);
    if (reqId !== requestSeq) return;
    const incoming = res.files || [];
    state.files = append ? [...state.files, ...incoming] : incoming;
    state.total = Number(res.total || 0);
    state.hasMore = Boolean(res.has_more);
    state.groups = null;
    if (elements.stat) elements.stat.textContent = `共 ${state.total} 张${state.total > state.files.length ? ` · 已加载 ${state.files.length}` : ''}`;
    renderLoadedFiles(); updatePagerUI();
  } catch (error) {
    if (reqId !== requestSeq) return;
    if (!append) { state.files = []; state.groups = null; state.total = 0; renderLoadedFiles(); updatePagerUI(); }
    if (elements.stat) elements.stat.textContent = '加载失败';
    showError(`加载失败：${error.message}`);
  }
}

// 轻量总数探测：只取 1 条，用于自动同步判断「图库是否真的变了」，避免无变化时整页重绘/截断已加载分页
export async function probeTotal() {
  const body = buildQueryBody(0);
  const res = await searchAdvanced({ ...body, limit: 1, offset: 0 });
  return Number(res.total || 0);
}

// 重载列表但保留用户已加载的条数（最多 2000 条、最多补 20 页），不把「加载更多」滚出来的内容打回第一页
export async function reloadImagesPreservingCount(minCount) {
  const target = Math.max(PAGE_SIZE, Math.min(Number(minCount) || PAGE_SIZE, 2000));
  await loadImages();
  let guard = 0;
  while (state.hasMore && !state.groups && state.files.length > 0 && state.files.length < target && guard < 20) {
    const before = state.files.length;
    await loadImages({ append: true });
    if (state.files.length === before) break;
    guard += 1;
  }
}

export function clearAllFilters() {
  state.selectedPaths.clear();
  elements.q.value = '';
  elements.scope.value = 'all';
  elements.tagType.value = '';
  elements.tagValue.value = '';
  elements.loraType.value = '';
  state.loraFilterId = '';
  state.favoriteOnly = false;
  setFavoriteOnly(false);
  state.groupBy = ''; state.groupByLora = false;
  elements.groupBySelect.value = '';
  state.folder = ''; state.collectionId = null; state.collectionName = ''; state.loraNameFilter = '';
  state.tagChips = []; state.statuses = []; state.ratings = [];
  state.dateFrom = ''; state.dateTo = ''; state.archHashFilter = ''; state.promptHashFilter = '';
  state.smartAlbumId = null; state.smartAlbumName = '';
  elements.dateFrom.value = ''; elements.dateTo.value = ''; elements.minRes.value = '0';
  renderTagValues(state.tagFilters, '');
}

// 智能相册：把当前筛选条件抽成可保存的快照，点开智能相册时把快照恢复回筛选状态并重新检索
export function collectFilterSnapshot() {
  const body = buildQueryBody(0);
  delete body.offset; delete body.limit; delete body.folder_paths;
  return {
    query: body,
    groupBy: state.groupBy || '',
    collectionName: state.collectionName || '',
  };
}

export function applyFilterSnapshot(snap) {
  const q = (snap && snap.query) || {};
  if (elements.q) elements.q.value = q.keyword || '';
  state.folder = q.folder || '';
  state.collectionId = q.collection_id ?? null;
  state.collectionName = (snap && snap.collectionName) || '';
  state.loraNameFilter = q.lora_name || '';
  state.archHashFilter = q.arch_hash || '';
  state.promptHashFilter = q.prompt_hash || '';
  state.statuses = Array.isArray(q.statuses) ? q.statuses.map(Number).filter((n) => n >= 0 && n <= 3) : [];
  state.ratings = Array.isArray(q.ratings) ? q.ratings.map(Number) : [];
  state.favoriteOnly = Boolean(q.favorite_only);
  setFavoriteOnly(state.favoriteOnly);
  state.groupBy = (snap && snap.groupBy) || '';
  if (elements.groupBySelect) elements.groupBySelect.value = state.groupBy;
  if (elements.sortSelect && q.sort) elements.sortSelect.value = q.sort;
  if (elements.dateFrom) elements.dateFrom.value = q.date_from || '';
  if (elements.dateTo) elements.dateTo.value = q.date_to || '';
  if (elements.minRes) elements.minRes.value = String(q.min_pixels || 0);
  if (elements.scope) elements.scope.value = 'all';
  state.tagChips = [];
  const pushChip = (id, mode) => {
    const tid = Number(id);
    if (!tid) return;
    const tag = (state.tagFilters || []).find((t) => t.id === tid);
    state.tagChips.push({ id: tid, name: tag ? tag.name : `标签#${tid}`, type: tag ? tag.type : '', mode });
  };
  for (const id of q.and_tags || []) pushChip(id, 'and');
  for (const id of q.not_tags || []) pushChip(id, 'not');
  state.loraFilterId = '';
  if (elements.tagType) elements.tagType.value = '';
  if (elements.tagValue) elements.tagValue.value = '';
  if (elements.loraType) elements.loraType.value = '';
  renderTagValues(state.tagFilters, '');
}

export function addTagCondition() {
  const tagId = Number(elements.tagValue.value || 0);
  if (!tagId) { showToast('请先选择标签类型和标签值'); return; }
  const tag = state.tagFilters.find((t) => t.id === tagId);
  if (!tag) return;
  const mode = elements.tagOp.value === 'not' ? 'not' : 'and';
  if (state.tagChips.some((c) => c.id === tagId && c.mode === mode)) { showToast('该标签条件已在列表中'); return; }
  state.tagChips.push({ id: tagId, name: tag.name, type: tag.type, mode });
  elements.tagType.value = '';
  renderTagValues(state.tagFilters, '');
  void loadImages();
}

export function renderChips() {
  if (!elements.activeChips) return;
  clear(elements.activeChips);
  const chips = [];
  if (state.folder) chips.push({ text: `目录：${state.folder.split('\\').pop()}`, onClear: () => { state.folder = ''; } });
  if (state.collectionId) chips.push({ text: `相册：${state.collectionName || state.collectionId}`, onClear: () => { state.collectionId = null; state.collectionName = ''; } });
  if (state.loraNameFilter) chips.push({ text: `LoRA：${state.loraNameFilter}`, onClear: () => { state.loraNameFilter = ''; } });
  if (state.loraFilterId) {
    const opt = elements.loraType?.selectedOptions?.[0]?.textContent || state.loraFilterId;
    chips.push({ text: `LoRA：${opt.split('（')[0]}`, onClear: () => { state.loraFilterId = ''; elements.loraType.value = ''; } });
  }
  if (state.favoriteOnly || state.view === 'favorite') chips.push({ text: '♥ 只看收藏', onClear: () => { state.favoriteOnly = false; setFavoriteOnly(false); if (state.view === 'favorite') state.view = 'album'; } });
  for (const c of state.tagChips) {
    chips.push({
      text: `${c.mode === 'not' ? '排除' : '含'} · ${c.name}`, cls: c.mode === 'not' ? 'filter-chip not' : 'filter-chip',
      onClear: () => { state.tagChips = state.tagChips.filter((x) => !(x.id === c.id && x.mode === c.mode)); },
    });
  }
  for (const s of state.statuses) chips.push({ text: `状态：${statusLabel(s)}`, onClear: () => { state.statuses = state.statuses.filter((x) => x !== s); } });
  for (const r of state.ratings) chips.push({ text: r === 0 ? '未评分' : `评分：${r} 星`, onClear: () => { state.ratings = state.ratings.filter((x) => x !== r); } });
  if (state.archHashFilter) chips.push({ text: `管线 #${state.archHashFilter}`, onClear: () => { state.archHashFilter = ''; } });
  if (state.promptHashFilter) chips.push({ text: `提示词 #${state.promptHashFilter}`, onClear: () => { state.promptHashFilter = ''; } });
  if (elements.dateFrom?.value || elements.dateTo?.value) {
    chips.push({ text: `日期：${elements.dateFrom?.value || '…'} ~ ${elements.dateTo?.value || '…'}`, onClear: () => { elements.dateFrom.value = ''; elements.dateTo.value = ''; } });
  }
  for (const c of chips) {
    elements.activeChips.appendChild(h('button', {
      type: 'button', class: c.cls || 'filter-chip', text: `${c.text}  ×`, title: '点击移除该筛选条件',
      on: { click: () => { c.onClear(); if (window.__refreshFilterWidgets) window.__refreshFilterWidgets(); void loadImages(); } },
    }));
  }
}
