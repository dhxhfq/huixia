import { getPrefs, getScanDirs, getSyncStatus, getVersion, listRecycleFiles, openImageFile, openImageFolder, savePrefs, thumbnailUrl, updateImageData, batchUserTags, batchFavorites, saveAssetMeta } from './api.js';
import { clearError, elements, hideLightbox, initConfirm, renderScopeOptions, renderTagValues, setBatchSelection, setFavoriteOnly, setGroupByLora, setLoading, setMode, setRecycleCount, showError, showToast, STATUS_META, statusShort, trapFocus, updateSelection, updateStatusHintBar } from './view.js';
import { refreshOriginMap, state, uiHooks } from './state.js';
import { applyFavoriteFilter, initFilters, loadTagFilters } from './filters.js';
import { batchMoveToRecycle, batchPurge, batchRestore, clearSelection, enterBatchModePreserve, exitBatchMode, initBatch, selectAllVisible, toggleBatchMode, toggleSelectAll, toggleSelection } from './batch.js';
import { copyText, fitLightbox, initLightbox, moveSelection, moveToRecycle, openImage, purgeFile, restoreFile, toggleFavoriteForCurrent, zoomLightboxIn, zoomLightboxOut } from './lightbox.js';
import { initSearchController, loadImages, clearAllFilters, addTagCondition, updatePagerUI, renderLoadedFiles, probeTotal, reloadImagesPreservingCount } from './search_controller.js';
import { initSidebar, loadFolderTree, loadCollectionsList, highlightSideNav } from './sidebar.js';
import { initBatchExtra } from './batch_extra.js';
import { initContextMenu } from './context_menu.js';
import { initInspector } from './inspector.js';
import { applySavedTheme, initSettings, openSettingsDialog, updateThemeButtonText } from './settings.js';
import { openCustomModal } from './modal.js';
import { h } from './dom.js';
import { initLoraModule, loadLorasView } from './loras.js';
import { initAnalyticsModule, loadAnalyticsView } from './analytics.js';
import { initRecipeModule, loadRecipesView, saveCurrentImageAsRecipe } from './recipes.js';
import { initCompareModule } from './compare.js';
import { initWorkflowUiModule } from './workflow_ui.js';
import { initComfyUiModule, mountComfySettings } from './comfy_ui.js';
import { initRefineModule, loadRefineView } from './refine_ui.js';
import { initDuplicatesModule, loadDuplicatesView } from './duplicates.js';

const VIEW_TITLES = {
  album: '全部图片', favorite: '收藏夹', recycle: '回收站',
  loras: 'LoRA 库', recipes: '配方与提示词库', analytics: '使用统计', duplicates: '重复与变体整理', refine: '细化任务',
};
const viewLoaders = {};
export function registerViewLoader(name, fn) { viewLoaders[name] = fn; }

// 仅记录从 LoRA / 统计等页面下钻到图库结果的来源；侧栏目录、相册等筛选不属于二级页面。
let drillReturnView = null;
function openDrillResults(sourceView, applyFilters) {
  drillReturnView = sourceView;
  applyFilters?.();
  switchView('album', { keepFilters: true });
}
function clearDrillReturn() { drillReturnView = null; }
function drillBack() {
  const source = drillReturnView;
  drillReturnView = null;
  if (source && viewLoaders[source]) switchView(source);
  else switchView('album');
}
function updateDrillBackButton() {
  const btn = document.getElementById('drillBackBtn');
  if (!btn) return;
  const galleryDrill = Boolean(drillReturnView) && (state.view === 'album' || state.view === 'favorite');
  btn.hidden = !galleryDrill;
  if (galleryDrill) btn.setAttribute('aria-label', `返回${VIEW_TITLES[drillReturnView] || '上一级'}`);
}

let lastClickedIndex = null;
let autoSyncBusy = false;
// 通过点空白关闭灯箱后，短时间内屏蔽落在底层卡片上的后续点击（防止连点 / 双击直接关闭又立刻重开灯箱）
let lightboxBlankClosedAt = 0;
const LIGHTBOX_BLANK_CLOSE_GUARD_MS = 400;
// 灯箱里这些区域属于可交互内容，点击不触发“点空白退出”；其余（遮罩、舞台空白、查看器留白/工具条两侧留白）都算空白
const LIGHTBOX_INTERACTIVE_SELECTOR = '.detail-panel, .lightbox-image, .lightbox-nav, .lightbox-zoom-bar, button, a, input, select, textarea, label, summary, details, .lb-lineage';
function isLightboxBlankTarget(target) {
  if (!target || target.nodeType !== 1 || !elements.lightbox.contains(target)) return false;
  return !target.closest(LIGHTBOX_INTERACTIVE_SELECTOR);
}

function updateBatchUI() {
  setBatchSelection(state.selectedPaths.size, state.files.length);
}

function handleCardClick(index, ev) {
  const isInputClick = ev?.target?.tagName === 'INPUT';
  if (isInputClick && !state.batchMode) {
    enterBatchModePreserve();
    toggleSelection(index);
    lastClickedIndex = index;
    return;
  }
  if (ev?.shiftKey && state.files.length) {
    if (!state.batchMode) enterBatchModePreserve();
    const anchor = (lastClickedIndex !== null && state.files[lastClickedIndex]) ? lastClickedIndex : index;
    const [a, b] = index < anchor ? [index, anchor] : [anchor, index];
    for (let i = a; i <= b; i++) if (state.files[i]) state.selectedPaths.add(state.files[i].fullpath);
    updateSelection(state.selectedPaths);
    updateBatchUI();
    lastClickedIndex = index;
    return;
  }
  if (state.batchMode || ev?.ctrlKey || ev?.metaKey) {
    if (!state.batchMode) enterBatchModePreserve();
    toggleSelection(index);
    lastClickedIndex = index;
    return;
  }
  lastClickedIndex = index;
  void openImage(index);
}

function goBackOneLevel() {
  if (!elements.confirmDialog.hidden) return;
  if (!document.getElementById('shortcutsModal').hidden) { document.getElementById('shortcutsModal').hidden = true; return; }
  if (!document.getElementById('formModal').hidden) return;
  if (elements.compareModal && !elements.compareModal.hidden) { elements.compareModal.hidden = true; return; }
  if (!elements.lightbox.hidden) { hideLightbox(); return; }
  if (state.focusMode) { setFocusMode(false); return; }
  if (state.batchMode) { exitBatchMode(); return; }
  if (drillReturnView && (state.view === 'album' || state.view === 'favorite')) { drillBack(); return; }
}

function setFocusMode(active) {
  state.focusMode = active;
  document.body.classList.toggle('focus-mode', active);
  showToast(active ? '已进入专注模式（按 Q 或 Esc 退出）' : '已退出专注模式');
}

export function switchView(view, { keepFilters = false } = {}) {
  exitBatchMode();
  hideLightbox();
  if (!keepFilters || !['album', 'favorite'].includes(view)) drillReturnView = null;
  if (view === 'status') {
    if (!keepFilters && !state.statuses.length) state.statuses = [1];
    view = 'album';
  }
  if (!keepFilters) {
    // 切换主导航（全部图片 / 收藏夹）时清掉上一次留下的检索与筛选，避免「收藏夹里明明有收藏却空着」
    state.folder = ''; state.collectionId = null; state.collectionName = '';
    state.smartAlbumId = null; state.smartAlbumName = '';
    state.statuses = []; state.ratings = []; state.tagChips = [];
    state.loraFilterId = ''; state.loraNameFilter = '';
    state.archHashFilter = ''; state.promptHashFilter = '';
    state.dateFrom = ''; state.dateTo = ''; state.minPixels = 0;
    state.groupBy = '';
    if (elements.q) elements.q.value = '';
    if (elements.scope) elements.scope.value = 'all';
    if (elements.tagType) elements.tagType.value = '';
    if (elements.tagValue) elements.tagValue.value = '';
    if (elements.loraType) elements.loraType.value = '';
    if (elements.groupBySelect) elements.groupBySelect.value = '';
    if (elements.dateFrom) elements.dateFrom.value = '';
    if (elements.dateTo) elements.dateTo.value = '';
    if (elements.minRes) elements.minRes.value = '0';
    state.favoriteOnly = view === 'favorite';
  } else if (view === 'favorite') {
    state.favoriteOnly = true;
  }
  setFavoriteOnly(state.favoriteOnly);
  state.view = view;
  state.mode = view === 'recycle' ? 'recycle' : 'album';
  if (state.mode === 'recycle') state.groupBy = '';
  setGroupByLora(state.groupBy === 'lora');

  for (const [name, sec] of [['album', elements.albumView], ['loras', elements.lorasView], ['recipes', elements.recipesView], ['analytics', elements.analyticsView], ['duplicates', elements.duplicatesView], ['refine', elements.refineView]]) {
    if (!sec) continue;
    sec.hidden = name === 'album' ? !(view === 'album' || view === 'favorite' || view === 'recycle') : name !== view;
  }
  if (elements.viewTitle) elements.viewTitle.textContent = VIEW_TITLES[view] || view;
  const isGallerySection = view === 'album' || view === 'favorite' || view === 'recycle';
  const isLibrarySection = view === 'album' || view === 'favorite';
  // 搜索 / 排序 / 筛选 / 视图 / 同步仅在「全部图片」「收藏夹」出现；回收站只保留一个返回入口和回收站自己的操作条
  for (const el of document.querySelectorAll('.gallery-only-ctrl')) el.hidden = !isLibrarySection;
  if (elements.statusFilterBar) elements.statusFilterBar.hidden = !isLibrarySection;
  if (elements.stat) {
    elements.stat.hidden = !isGallerySection;
    if (!isGallerySection) elements.stat.textContent = '';
  }
  if (!isLibrarySection && elements.filterPanel) elements.filterPanel.hidden = true;
  setMode(state.mode);
  updateDrillBackButton();
  refreshFilterWidgets();
  highlightSideNav();
  void loadFolderTree();

  if (view === 'album' || view === 'favorite' || view === 'recycle') {
    if (view === 'recycle') void refreshOriginMap();
    if (view !== 'recycle') void updateRecycleCount();
    void loadImages().then(() => updatePagerUI());
  } else if (viewLoaders[view]) {
    void viewLoaders[view]();
  }
}

async function updateRecycleCount() {
  try { setRecycleCount((await listRecycleFiles()).length); }
  catch { setRecycleCount('?'); }
}

async function refreshImages() {
  setLoading(true);
  try {
    await updateImageData();
    const dirs = await getScanDirs();
    state.boundDirs = dirs;
    renderScopeOptions(dirs);
    state.imageInfo.clear();
    await loadTagFilters();
    await loadFolderTree();
    await loadCollectionsList();
    if (state.view === 'album' || state.view === 'favorite') await loadImages();
    else if (viewLoaders[state.view]) await viewLoaders[state.view]();
    await updateRecycleCount();
    showToast(`已扫描同步：当前共 ${state.mode === 'recycle' ? state.files.length : state.total} 张`);
  } catch (error) {
    showToast(`同步失败：${error.message}`);
  } finally {
    setLoading(false);
  }
}

// 后端目录监听（FileSystemWatcher）把新图同步入库后会递增 version；前端只做极轻量的版本探测，
// 有变化才进入 autoSyncNewImages 重载界面，没变化完全不碰列表与滚动位置。
let lastSyncVersion = null;
let syncPingBusy = false;
async function pollSyncVersion() {
  if (syncPingBusy || autoSyncBusy) return;
  if (document.visibilityState && document.visibilityState !== 'visible') return;
  syncPingBusy = true;
  try {
    const st = await getSyncStatus();
    if (lastSyncVersion === null) { lastSyncVersion = st.version; return; }
    if (st.version !== lastSyncVersion) {
      lastSyncVersion = st.version;
      await autoSyncNewImages();
    }
  } catch { /* 服务暂不可用时静默重试 */ } finally { syncPingBusy = false; }
}

async function autoSyncNewImages() {
  if (autoSyncBusy || state.mode !== 'album' || state.batchMode) return;
  if (!elements.lightbox.hidden || !elements.confirmDialog.hidden || !document.getElementById('formModal').hidden) return;
  autoSyncBusy = true;
  try {
    await updateImageData();
    if (state.view !== 'album' && state.view !== 'favorite') return;
    if (state.groupBy) return; // 分组视图重算成本高，保留手动刷新
    const prevTotal = state.total;
    const loadedCount = state.files.length;
    // 先只探总数：文件集合没变就完全不重绘，保留已加载分页与滚动位置
    const newTotal = await probeTotal();
    if (newTotal === prevTotal) return;
    const scrollTop = elements.workspaceContent?.scrollTop || 0;
    await reloadImagesPreservingCount(loadedCount);
    if (elements.workspaceContent) elements.workspaceContent.scrollTop = scrollTop;
    const added = state.total - prevTotal;
    void loadTagFilters();
    void loadFolderTree();
    showToast(added > 0 ? `自动同步：新图 +${added}` : `图库变动已同步（当前视图 ${state.total} 张）`);
  } catch { /* 后台静默重试 */ } finally {
    autoSyncBusy = false;
  }
}

function refreshFilterWidgets() {
  const isLibrarySection = state.view === 'album' || state.view === 'favorite';
  updateStatusHintBar(state.statuses, isLibrarySection && state.mode !== 'recycle');
  // 评分与状态芯片高亮同步（状态快捷筛选在图片区顶部，筛选面板里不再重复一份）
  for (const btn of elements.ratingChips?.querySelectorAll('button[data-val]') || []) {
    const v = Number(btn.dataset.val);
    btn.setAttribute('aria-pressed', String(state.ratings.includes(v)));
  }
  for (const btn of elements.statusFilterChips?.querySelectorAll('button[data-status]') || []) {
    const v = Number(btn.dataset.status);
    const active = v === 0 ? state.statuses.length === 0 : (state.statuses.length === 1 && state.statuses[0] === v);
    btn.setAttribute('aria-pressed', String(active));
  }
  highlightSideNav();
}
window.__refreshFilterWidgets = refreshFilterWidgets;

function buildRatingAndStatusChips() {
  for (const btn of elements.ratingChips?.children || []) btn.remove();
  const ratingOpts = [{ v: 0, t: '未评分' }, { v: 5, t: '5★' }, { v: 4, t: '4★' }, { v: 3, t: '3★' }, { v: 2, t: '2★' }, { v: 1, t: '1★' }];
  for (const ro of ratingOpts) {
    elements.ratingChips?.appendChild(h('button', {
      type: 'button', class: 'mini-chip', text: ro.t, dataset: { val: ro.v }, 'aria-pressed': 'false',
      on: { click: () => { const arr = state.ratings; state.ratings = arr.includes(ro.v) ? arr.filter((x) => x !== ro.v) : [...arr, ro.v]; refreshFilterWidgets(); void loadImages(); } },
    }));
  }
  const statusHost = elements.statusFilterChips;
  if (!statusHost) return;
  statusHost.replaceChildren();
  statusHost.appendChild(h('button', {
    type: 'button', class: 'status-filter-chip', dataset: { status: '0' }, 'aria-pressed': 'true',
    style: '--st-color:var(--accent);--st-bg:var(--accent-soft)',
    title: '显示全部状态的图片（点击清空状态筛选）',
    on: { click: () => { state.statuses = []; refreshFilterWidgets(); void loadImages(); } },
  }, h('span', { class: 'status-dot', style: 'background:var(--muted)' }), '全部'));
  for (const s of STATUS_META.filter((x) => x.id > 0)) {
    statusHost.appendChild(h('button', {
      type: 'button', class: 'status-filter-chip', dataset: { status: String(s.id) }, 'aria-pressed': 'false',
      style: `--st-color:${s.color};--st-bg:${s.color}1a`,
      title: `${s.label}：${s.hint}`,
      on: {
        click: () => {
          state.statuses = (state.statuses.length === 1 && state.statuses[0] === s.id) ? [] : [s.id];
          refreshFilterWidgets(); void loadImages();
        },
      },
    }, h('span', { class: 'status-dot', style: `background:${s.color}` }), s.label));
  }
}
function statusNameShort(id) { return statusShort(id); }

async function applyStatusToTarget(status) {
  if (state.mode === 'recycle') return;
  const paths = !elements.lightbox.hidden
    ? [state.files[state.activeIndex]?.fullpath].filter(Boolean)
    : state.files.filter((f) => state.selectedPaths.has(f.fullpath)).map((f) => f.fullpath);
  if (!paths.length) { showToast('请先打开图片，或在网格中勾选目标图片'); return; }
  try {
    await saveAssetMeta({ paths, status });
    showToast(`已标记为「${statusNameShort(status)}」（${paths.length} 张）`);
    for (const f of state.files) if (paths.includes(f.fullpath)) f.status = status;
    const sel = document.querySelector('.asset-inspector select');
    if (sel) sel.value = String(status);
    renderLoadedSoft();
  } catch (e) { showToast('状态设置失败：' + e.message); }
}

function showShortcutsHelp() {
  openCustomModal('键盘快捷键速查', (box) => {
    const rows = [
      ['Q', '专注模式（隐藏侧栏与文字，纯图浏览）'], ['F', '收藏当前打开或选中的图片'],
      ['1 / 2 / 3', '设为：1 精选通过（定稿留用） / 2 淘汰（移入回收站） / 3 待精修（去细化）'], ['0', '清除工作流状态'],
      ['Ctrl + A', '进入批量并全选已加载（再按取消）'], ['Ctrl / Shift + 点击', '多选 / 连续范围选择（自动进入多选）'],
      ['右键图片', '打开操作菜单：收藏 / 状态 / 多选 / 移到回收站'],
      ['← / →', '灯箱中切换上一张 / 下一张'], ['+ / - / R', '灯箱中放大 / 缩小 / 适应窗口'],
      ['滚轮 / 双击 / 拖动', '灯箱中缩放细节；放大后拖动平移；双击放大或还原'], ['Esc', '逐级返回：弹层 → 灯箱 → 批量 → 回收站'],
      ['?', '打开本快捷键说明'],
    ];
    for (const [k, desc] of rows) {
      box.appendChild(h('div', { style: 'display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px dashed var(--border);' },
        h('strong', { text: k }), h('span', { text: desc, style: 'color:var(--muted);' })));
    }
  });
}

let stickyOpsRaf = 0;
function scheduleStickyOpsUpdate() {
  if (stickyOpsRaf) return;
  stickyOpsRaf = requestAnimationFrame(() => {
    stickyOpsRaf = 0;
    updateStickyOpsState();
  });
}
function updateStickyOpsState() {
  const content = elements.workspaceContent;
  if (!content) return;
  const contentTop = content.getBoundingClientRect().top;
  const scrolled = content.scrollTop > 0;
  for (const el of content.querySelectorAll('.sticky-ops, .gallery-quickbar')) {
    if (!el.getClientRects().length) { el.classList.remove('is-stuck'); continue; }
    el.classList.toggle('is-stuck', scrolled && el.getBoundingClientRect().top <= contentTop + 0.5);
  }
}

function bindEvents() {
  initConfirm();
  initBatch({ render: () => { renderLoadedFiles(); updateBatchUI(); }, loadImages, updateRecycleCount, openImage });
  initLightbox({ loadImages: (opts) => loadImages(opts), reloadImagesPreservingCount: (minCount) => reloadImagesPreservingCount(minCount), updateRecycleCount });
  initFilters({ loadImages });
  initSearchController({ handleCardClick, updateBatchUI });
  initInspector({ onMetaChanged: () => { renderLoadedSoft(); } });
  initSettings({ afterBoundDirsChange: async () => { const dirs = await getScanDirs(); state.boundDirs = dirs; renderScopeOptions(dirs); await loadTagFilters(); }, renderComfySettings: mountComfySettings });
  initComfyUiModule();
  initRefineModule({ switchView, loadImages, openImage, onRefineDone: () => { if (state.view === 'album' || state.view === 'favorite') void autoSyncNewImages(); } });
  registerViewLoader('refine', loadRefineView);
  registerViewLoader('duplicates', loadDuplicatesView);
  initDuplicatesModule({ switchView, loadImages, reloadDuplicates: () => { if (state.view === 'duplicates') void loadDuplicatesView(); } });
  initSidebar({ switchView, loadImages, openRefineTasks: () => { if (uiHooks.openRefineTasks) uiHooks.openRefineTasks(); } });
  initBatchExtra({ loadImages, exitBatch: exitBatchMode, refreshSidebar: () => { void loadCollectionsList(); } });
  initContextMenu({ openImage: (index) => openImage(index), loadImages: (opts) => loadImages(opts) });
  initCompareModule();
  initWorkflowUiModule({ switchView, loadImages });

  elements.searchBtn.addEventListener('click', () => { void loadImages(); });
  elements.q.addEventListener('keydown', (e) => { if (e.key === 'Enter') void loadImages(); });
  elements.clearBtn.addEventListener('click', () => { clearAllFilters(); refreshFilterWidgets(); void loadImages(); });
  elements.filterToggleBtn.addEventListener('click', () => {
    elements.filterPanel.hidden = !elements.filterPanel.hidden;
    elements.filterToggleBtn.setAttribute('aria-pressed', String(!elements.filterPanel.hidden));
    elements.filterToggleBtn.textContent = elements.filterPanel.hidden ? '筛选 ▾' : '收起筛选 ▴';
  });
  elements.sortSelect.addEventListener('change', () => { state.sort = elements.sortSelect.value; void loadImages(); });
  elements.viewModeBtn.addEventListener('click', () => {
    state.viewMode = state.viewMode === 'grid' ? 'list' : 'grid';
    elements.viewModeBtn.textContent = state.viewMode === 'grid' ? '列表' : '网格';
    void loadImages();
  });
  elements.thumbSizeRange.value = String(state.thumbSize);
  elements.thumbSizeRange.addEventListener('input', () => {
    state.thumbSize = Number(elements.thumbSizeRange.value);
    renderLoadedSoft();
  });
  elements.thumbSizeRange.addEventListener('change', () => {
    void savePrefs({ thumb_size: Number(elements.thumbSizeRange.value) }).catch(() => {});
  });

  elements.tagType.addEventListener('change', () => renderTagValues(state.tagFilters, elements.tagType.value));
  elements.addTagFilterBtn.addEventListener('click', addTagCondition);
  elements.loraType.addEventListener('change', () => {
    state.loraFilterId = elements.loraType.value;
    state.selectedPaths.clear();
    void loadImages();
  });
  elements.groupBySelect.addEventListener('change', () => {
    state.groupBy = elements.groupBySelect.value;
    if (state.groupBy) { state.folder = state.folder || ''; }
    void loadImages();
  });
  elements.groupBtn.addEventListener('click', () => {
    state.groupBy = state.groupBy ? '' : 'lora';
    elements.groupBySelect.value = state.groupBy;
    setGroupByLora(Boolean(state.groupBy));
    void loadImages();
  });

  for (const id of ['dateFrom', 'dateTo', 'minRes']) elements[id].addEventListener('change', () => { state.dateFrom = elements.dateFrom.value; state.dateTo = elements.dateTo.value; void loadImages(); });
  elements.scope.addEventListener('change', () => { state.selectedPaths.clear(); void loadImages(); });

  elements.loadMoreBtn.addEventListener('click', () => { void loadImages({ append: true }); });
  elements.workspaceContent.addEventListener('scroll', updateStickyOpsState, { passive: true });
  new MutationObserver(scheduleStickyOpsUpdate).observe(elements.workspaceContent, { childList: true, subtree: true });
  window.addEventListener('resize', scheduleStickyOpsUpdate);
  scheduleStickyOpsUpdate();
  elements.workspaceContent.addEventListener('scroll', () => {
    const el = elements.workspaceContent;
    if (el && state.hasMore && !state.groups && state.mode !== 'recycle' && el.scrollHeight - el.scrollTop - el.clientHeight < 400) {
      if (!state.loadingMore) {
        state.loadingMore = true;
        void loadImages({ append: true }).finally(() => { state.loadingMore = false; });
      }
    }
  });

  elements.batchBtn.addEventListener('click', () => { toggleBatchMode(!state.batchMode); });
  elements.selectAllBtn.addEventListener('click', selectAllVisible);
  elements.clearSelectionBtn.addEventListener('click', () => {
    if (state.mode === 'recycle' || state.selectedPaths.size === 0) exitBatchMode();
    else clearSelection();
  });
  elements.batchRecycleBtn.addEventListener('click', () => { void batchMoveToRecycle(); });
  elements.batchRestoreBtn.addEventListener('click', () => { void batchRestore(); });
  elements.batchPurgeBtn.addEventListener('click', () => { void batchPurge(); });
  elements.batchBackBtn.addEventListener('click', goBackOneLevel);

  elements.backBtn.addEventListener('click', goBackOneLevel);
  elements.favImageBtn.addEventListener('click', () => { void toggleFavoriteForCurrent(); });
  elements.toRecycleBtn.addEventListener('click', () => { void moveToRecycle(); });
  elements.restoreBtn.addEventListener('click', () => { void restoreFile(); });
  elements.purgeBtn.addEventListener('click', () => { void purgeFile(); });

  document.addEventListener('click', (event) => {
    const currentMenu = event.target.closest?.('.mini-menu');
    const menuItem = event.target.closest?.('.mini-menu-pop button');
    document.querySelectorAll('.mini-menu[open]').forEach((menu) => {
      if (menu !== currentMenu) menu.removeAttribute('open');
    });
    if (menuItem) currentMenu?.removeAttribute('open');
  });

  // 点空白退出：以 pointerdown 时的落点判断是否点在空白处。
  // 不能只看 click 的 target——缩放后拖动图片会启用指针捕获，click 的 target 会被重定向成舞台，导致“点图片也退出”
  // 或反过来误判空白；同时去掉拖动后的 350ms 黑窗，拖完马上点空白也能退出。
  let lightboxBlankPointerDown = false;
  elements.lightbox.addEventListener('pointerdown', (e) => {
    lightboxBlankPointerDown = e.button === 0 && isLightboxBlankTarget(e.target);
  }, true);
  elements.lightbox.addEventListener('click', (e) => {
    const wasBlankDown = lightboxBlankPointerDown;
    lightboxBlankPointerDown = false;
    if (!wasBlankDown || !isLightboxBlankTarget(e.target)) return;
    lightboxBlankClosedAt = performance.now();
    hideLightbox();
    e.stopPropagation();
  });
  // 捕获阶段吞掉关闭后紧接着落在卡片上的那一下点击（双击空白关闭时第二次点击会命中底下的卡片/图片并重新打开灯箱）
  document.addEventListener('click', (e) => {
    if (elements.lightbox.hidden && performance.now() - lightboxBlankClosedAt < LIGHTBOX_BLANK_CLOSE_GUARD_MS) {
      e.stopPropagation();
      e.preventDefault();
    }
  }, true);
  elements.prevBtn.addEventListener('click', () => moveSelection(-1));
  elements.nextBtn.addEventListener('click', () => moveSelection(1));
  elements.copyPosBtn.addEventListener('click', () => { void copyText(elements.lbPos.textContent, '正向提示词'); });
  elements.copyAllBtn.addEventListener('click', () => {
    const file = state.files[state.activeIndex];
    const info = file && state.imageInfo.get(file.fullpath);
    if (info) void copyText(info, '全部参数');
  });
  elements.openBtn.addEventListener('click', async () => {
    const f = state.files[state.activeIndex]; if (!f) return;
    try { await openImageFile(f.fullpath); } catch (e) { showToast(`打开失败：${e.message}`); }
  });
  elements.folderBtn.addEventListener('click', async () => {
    const f = state.files[state.activeIndex]; if (!f) return;
    try { await openImageFolder(f.fullpath); } catch (e) { showToast(`打开文件夹失败：${e.message}`); }
  });

  document.getElementById('drillBackBtn')?.addEventListener('click', drillBack);
  document.getElementById('focusModeBtn')?.addEventListener('click', () => setFocusMode(!state.focusMode));
  document.getElementById('openSettingsBtn')?.addEventListener('click', () => { void openSettingsDialog(); });
  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    document.body.classList.toggle('dark');
    const theme = document.body.classList.contains('dark') ? 'dark' : 'light';
    updateThemeButtonText();
    void savePrefs({ theme }).catch(() => {});
  });
  document.getElementById('shortcutsCloseBtn')?.addEventListener('click', () => { document.getElementById('shortcutsModal').hidden = true; });

  document.addEventListener('keydown', (e) => {
    if (!elements.confirmDialog.hidden || !document.getElementById('formModal').hidden) return;
    if (e.key === 'Escape') { goBackOneLevel(); return; }
    const tag = e.target?.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
    if (typing) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      if (state.mode === 'recycle' || state.view !== 'album') void loadImages();
      if (!state.batchMode) toggleBatchMode(true);
      toggleSelectAll();
      return;
    }
    if (e.key === '?' || (e.shiftKey && e.key === '/')) { e.preventDefault(); showShortcutsHelp(); return; }
    if (!document.getElementById('shortcutsModal').hidden) return;

    const key = e.key.toLowerCase();
    if (!elements.lightbox.hidden && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomLightboxIn(); return; }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomLightboxOut(); return; }
      if (key === 'r') { e.preventDefault(); fitLightbox(); return; }
    }
    if (key === 'q') { setFocusMode(!state.focusMode); return; }
    if (e.key === 'ArrowLeft' && !elements.lightbox.hidden) { moveSelection(-1); return; }
    if (e.key === 'ArrowRight' && !elements.lightbox.hidden) { moveSelection(1); return; }
    if (key === 'f' && state.mode !== 'recycle') {
      if (!elements.lightbox.hidden) void toggleFavoriteForCurrent();
      else {
        const paths = state.files.filter((f) => state.selectedPaths.has(f.fullpath)).map((f) => f.fullpath);
        if (paths.length) { void batchFavorites(paths, 'add').then(() => { showToast(`已收藏 ${paths.length} 张`); void loadImages(); }); }
      }
      return;
    }
    if (/^[0-3]$/.test(e.key) && state.mode !== 'recycle') {
      if (e.key !== '0' || pathsOrLightboxHasTarget()) void applyStatusToTarget(Number(e.key));
    }
  });

  setInterval(() => { if (!document.visibilityState || document.visibilityState === 'visible') void pollSyncVersion(); }, 2500);
  setInterval(() => { if (!document.visibilityState || document.visibilityState === 'visible') void autoSyncNewImages(); }, 15000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { void pollSyncVersion(); void autoSyncNewImages(); } });
}

function pathsOrLightboxHasTarget() {
  if (!elements.lightbox.hidden && state.files[state.activeIndex]) return true;
  return state.selectedPaths.size > 0;
}

function updateBatchUIOnly() {
  updateBatchUI();
}
function renderLoadedSoft() {
  renderLoadedFiles();
}

async function boot() {
  const ver = await getVersion().catch(() => null);
  state.appVersion = ver?.version || '';
  if (state.appVersion) {
    document.title = `绘匣 v${state.appVersion} · AI 图片资产工作台`;
    const badge = document.getElementById('appVersion');
    if (badge) badge.textContent = `v${state.appVersion}`;
  }
  const prefs = await getPrefs().catch(() => null);
  applySavedTheme(prefs?.theme || 'light');
  if (prefs?.thumb_size) state.thumbSize = Number(prefs.thumb_size) || 210;
  void refreshOriginMap();
  const dirs = await getScanDirs();
  state.boundDirs = dirs;
  renderScopeOptions(dirs);
  state.loraFilterId = '';
  buildRatingAndStatusChips();
  initLoraModule({
    onOpenLoraImages: (key) => openDrillResults('loras', () => { state.loraNameFilter = key; }),
  });
  initAnalyticsModule({
    onFilterLora: (name) => openDrillResults('analytics', () => { state.loraNameFilter = name; }),
    onFilterTag: (type, name) => {
      void loadTagFilters().then(() => {
        const tag = state.tagFilters.find((t) => t.type === type && t.name === name);
        if (!tag) { showToast('未找到该标签'); return; }
        openDrillResults('analytics', () => {
          state.tagChips = [{ id: tag.id, name: tag.name, type, mode: 'and' }];
        });
      });
    },
    onFilterStatus: (status) => openDrillResults('analytics', () => {
      state.statuses = [Number(status)];
    }),
    onFilterRating: (rating) => openDrillResults('analytics', () => {
      state.ratings = [Number(rating)];
    }),
    onFilterDate: (date) => {
      const day = String(date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
      openDrillResults('analytics', () => {
        state.dateFrom = day;
        state.dateTo = day;
        if (elements.dateFrom) elements.dateFrom.value = day;
        if (elements.dateTo) elements.dateTo.value = day;
      });
    },
    onOpenAll: () => switchView('album'),
    onOpenSettings: () => openSettingsDialog(),
  });
  registerViewLoader('loras', loadLorasView);
  registerViewLoader('analytics', loadAnalyticsView);
  initRecipeModule({});
  registerViewLoader('recipes', loadRecipesView);
  elements.saveRecipeBtn?.addEventListener('click', () => void saveCurrentImageAsRecipe(state.files[state.activeIndex]));
  elements.remixBtn?.addEventListener('click', () => {
    const f = state.files[state.activeIndex];
    if (!f) return;
    if (uiHooks.openComfyDialog) void uiHooks.openComfyDialog({ path: f.fullpath });
    else void copyText(state.imageInfo.get(f.fullpath) || '', '当前图片完整参数');
  });
  bindEvents();
  switchView('album');
  void loadTagFilters();
  void loadFolderTree();
  void loadCollectionsList();
  void updateRecycleCount();
}

void boot().catch((e) => {
  window.__lastBootError = String(e?.stack || e);
  showError('界面初始化失败：' + (e?.message || String(e)));
  elements.stat.textContent = '初始化失败';
});
