import { deleteFiles, getRecycleDirAsync, moveFiles, rebuildIndex } from './api.js';
import { askConfirm, elements, hideLightbox, setBatchMode, setBatchSelection, showToast, updateSelection } from './view.js';
import { getOriginMap, refreshOriginMap, state } from './state.js';

let h = { render: () => {}, loadImages: async () => {}, updateRecycleCount: async () => {}, openImage: async () => {} };

export function initBatch(hooks) {
  h = { ...h, ...hooks };
}

function syncSelection() {
  updateSelection(state.selectedPaths);
  setBatchSelection(state.selectedPaths.size, state.files.length);
}

const setBatchBusy = (busy) => setBatchSelection(state.selectedPaths.size, state.files.length, busy);

export function handleCardClick(index) {
  if (state.batchMode) toggleSelection(index);
  else void h.openImage(index);
}

export function toggleSelection(index) {
  const file = state.files[index];
  if (!file) return;
  if (state.selectedPaths.has(file.fullpath)) state.selectedPaths.delete(file.fullpath);
  else state.selectedPaths.add(file.fullpath);
  syncSelection();
}

function selectedFiles(override = null) {
  if (Array.isArray(override) && override.length) return override;
  return state.files.filter((file) => state.selectedPaths.has(file.fullpath));
}

function updateBatchUI() {
  setBatchMode(state.batchMode, state.mode);
  setBatchSelection(state.selectedPaths.size, state.files.length);
}

export function toggleBatchMode(active) {
  if (active === state.batchMode) return;
  state.batchMode = active;
  state.selectedPaths.clear();
  if (active) hideLightbox();
  updateBatchUI();
  h.render();
}

// 进入批量但保留已有选择（Ctrl / Shift 点击、复选框、右键「选中」时使用）
export function enterBatchModePreserve() {
  if (state.batchMode) return;
  state.batchMode = true;
  hideLightbox();
  updateBatchUI();
  h.render();
}

export function exitBatchMode() {
  if (!state.batchMode) return;
  state.batchMode = false;
  state.selectedPaths.clear();
  updateBatchUI();
  h.render();
}

export function selectAllVisible() {
  for (const file of state.files) state.selectedPaths.add(file.fullpath);
  syncSelection();
}

export function clearSelection() {
  state.selectedPaths.clear();
  syncSelection();
}

export function toggleSelectAll() {
  if (state.selectedPaths.size === state.files.length && state.files.length > 0) clearSelection();
  else selectAllVisible();
}

function failedNameSet(errors) {
  return new Set((errors || []).map((msg) => String(msg).split('：')[0]));
}

export async function batchMoveToRecycle(filesOverride = null) {
  const files = selectedFiles(filesOverride);
  if (!files.length) return;
  const paths = files.map((file) => file.fullpath);
  if (!await askConfirm(`确定把选中的 ${files.length} 张图片移到回收站吗？\n之后可在回收站中逐张或批量恢复原位置。`, '批量移到回收站', `移到回收站（${files.length}）`)) return;
  elements.refreshBtn.disabled = true;
  setBatchBusy(true);
  try {
    const recycleDir = await getRecycleDirAsync();
    if (!recycleDir) throw new Error('回收站目录未初始化');
    const res = await moveFiles(paths, recycleDir, { continueOnError: true, throwOnError: false });
    const errors = Array.isArray(res.errors) ? res.errors : [];
    const failed = failedNameSet(errors);
    const movedCount = Number(res.moved || 0);
    for (const file of files) if (!failed.has(file.name)) state.imageInfo.delete(file.fullpath);
    await refreshOriginMap();
    if (movedCount > 0) exitBatchMode();
    showToast(errors.length
      ? `已把 ${movedCount} 张移到回收站，${errors.length} 张失败：${errors[0]}`
      : `已把 ${movedCount} 张移到回收站`);
    await h.loadImages();
    await h.updateRecycleCount();
  } catch (error) {
    showToast(`批量移到回收站失败：${error.message}`);
  } finally {
    setBatchBusy(false);
    elements.refreshBtn.disabled = false;
  }
}

export async function batchRestore(filesOverride = null) {
  const files = selectedFiles(filesOverride);
  if (!files.length) return;
  await refreshOriginMap();
  const origin = getOriginMap();
  const groups = new Map();
  const missing = [];
  for (const file of files) {
    const src = origin.get(file.fullpath);
    const parent = src ? src.slice(0, src.lastIndexOf('\\')) : '';
    if (!parent) { missing.push(file.name); continue; }
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push({ from: file.fullpath, to: src, name: file.name });
  }
  if (!groups.size) {
    showToast('找不到原路径记录，请手动移回原目录');
    return;
  }
  const restorable = files.length - missing.length;
  const message = missing.length
    ? `确定恢复 ${restorable} 张？（另有 ${missing.length} 张找不到原路径记录，将保留在回收站）`
    : `确定把选中的 ${files.length} 张恢复到原位置？`;
  if (!await askConfirm(message, '批量恢复原位置', `恢复（${restorable}）`)) return;
  elements.refreshBtn.disabled = true;
  setBatchBusy(true);
  try {
    let done = 0;
    const errors = [];
    // 逐组继续搬运：某组失败不阻断其他组，服务端逐文件返回 errors/moved
    for (const [parent, items] of groups) {
      try {
        const res = await moveFiles(items.map((item) => item.from), parent, { continueOnError: true, throwOnError: false });
        done += Number(res.moved || 0);
        for (const err of res.errors || []) errors.push(err);
      } catch (error) {
        errors.push(error.message);
      }
    }
    await refreshOriginMap();
    for (const file of files) state.imageInfo.delete(file.fullpath);
    if (done > 0) await rebuildIndex();
    if (done > 0) exitBatchMode();
    const parts = [`已恢复 ${done} 张`];
    if (missing.length) parts.push(`${missing.length} 张无原路径记录`);
    if (errors.length) parts.push(`${errors.length} 张失败：${errors[0]}`);
    showToast(parts.join('，'));
    await h.loadImages();
    await h.updateRecycleCount();
  } catch (error) {
    showToast(`批量恢复失败：${error.message}`);
  } finally {
    setBatchBusy(false);
    elements.refreshBtn.disabled = false;
  }
}

export async function batchPurge(filesOverride = null) {
  const files = selectedFiles(filesOverride);
  if (!files.length) return;
  if (!await askConfirm(`永久删除选中的 ${files.length} 张图片？此操作不可恢复。`, '批量永久删除', '下一步')) return;
  if (!await askConfirm(`再次确认：真的要从磁盘永久删除这 ${files.length} 张图片吗？`, '再次确认', `永久删除（${files.length}）`)) return;
  elements.refreshBtn.disabled = true;
  setBatchBusy(true);
  try {
    await deleteFiles(files.map((file) => file.fullpath));
    await refreshOriginMap();
    for (const file of files) state.imageInfo.delete(file.fullpath);
    await rebuildIndex();
    exitBatchMode();
    showToast(`已永久删除 ${files.length} 张`);
    await h.loadImages();
    await h.updateRecycleCount();
  } catch (error) {
    showToast(`批量永久删除失败：${error.message}`);
  } finally {
    setBatchBusy(false);
    elements.refreshBtn.disabled = false;
  }
}