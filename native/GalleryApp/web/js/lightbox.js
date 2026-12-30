import { deleteFiles, getImageInfo, getRecycleDirAsync, imageUrl, isImageFavorite, moveFiles, rebuildIndex, toggleFavorite } from './api.js';
import { parseGenInfo, parseLoraCombos, parseParameterPairs } from './metadata.js';
import { askConfirm, elements, hideLightbox, renderMetadata, setFavoriteButton, showLightbox, showToast, updateCardFavorite } from './view.js';
import { currentFile, getOriginMap, refreshOriginMap, state } from './state.js';
import { loadInspectorForFile } from './inspector.js';
import { refreshLightboxLineage } from './refine_ui.js';

let h = { loadImages: async () => {}, reloadImagesPreservingCount: null, updateRecycleCount: async () => {} };

const zoom = { scale: 1, tx: 0, ty: 0 };
let drag = null;
let lastDragEndAt = 0;
let zoomBound = false;
let favoriteCheckSeq = 0;

function fitRatio() {
  const img = elements.lbImg;
  if (!img || !img.naturalWidth || !img.naturalHeight || !img.offsetWidth || !img.offsetHeight) return 1;
  return Math.min(img.offsetWidth / img.naturalWidth, img.offsetHeight / img.naturalHeight);
}

function maxZoomScale() {
  return Math.min(64, Math.max(8, 4 / Math.max(fitRatio(), 0.01)));
}

function canPan() {
  const stage = elements.lbStage;
  const img = elements.lbImg;
  if (!stage || !img || zoom.scale <= 1.001) return false;
  return img.offsetWidth * zoom.scale > stage.clientWidth + 1 || img.offsetHeight * zoom.scale > stage.clientHeight + 1;
}

function clampPan() {
  const stage = elements.lbStage;
  const img = elements.lbImg;
  if (!stage || !img) return;
  const maxX = Math.max(0, (img.offsetWidth * zoom.scale - stage.clientWidth) / 2);
  const maxY = Math.max(0, (img.offsetHeight * zoom.scale - stage.clientHeight) / 2);
  zoom.tx = Math.max(-maxX, Math.min(maxX, zoom.tx));
  zoom.ty = Math.max(-maxY, Math.min(maxY, zoom.ty));
}

function applyZoomTransform() {
  const img = elements.lbImg;
  const stage = elements.lbStage;
  if (!img) return;
  img.style.transform = zoom.scale <= 1.0005 && Math.abs(zoom.tx) < 0.05 && Math.abs(zoom.ty) < 0.05
    ? ''
    : `translate(${zoom.tx.toFixed(2)}px, ${zoom.ty.toFixed(2)}px) scale(${zoom.scale.toFixed(4)})`;
  stage?.classList.toggle('can-pan', canPan());
  const percent = Math.max(1, Math.round(zoom.scale * fitRatio() * 100));
  if (elements.lbZoomLabel) elements.lbZoomLabel.textContent = `${percent}%`;
  const zoomed = zoom.scale > 1.001;
  const maxed = zoom.scale >= maxZoomScale() - 0.001;
  if (elements.zoomOutBtn) elements.zoomOutBtn.disabled = !zoomed;
  if (elements.zoomFitBtn) elements.zoomFitBtn.disabled = !zoomed;
  if (elements.zoomInBtn) elements.zoomInBtn.disabled = maxed;
  if (elements.zoomActualBtn) {
    const atActual = Math.abs(zoom.scale * fitRatio() - 1) < 0.005;
    elements.zoomActualBtn.disabled = maxed || atActual;
  }
}

function zoomAt(targetScale, clientX, clientY) {
  const stage = elements.lbStage;
  if (!stage) return;
  const next = Math.max(1, Math.min(maxZoomScale(), targetScale));
  if (Math.abs(next - zoom.scale) < 0.0005) return;
  const rect = stage.getBoundingClientRect();
  const cx = clientX - rect.left - rect.width / 2;
  const cy = clientY - rect.top - rect.height / 2;
  const k = next / zoom.scale;
  zoom.tx = cx - (cx - zoom.tx) * k;
  zoom.ty = cy - (cy - zoom.ty) * k;
  zoom.scale = next;
  if (zoom.scale <= 1.0005) { zoom.scale = 1; zoom.tx = 0; zoom.ty = 0; }
  clampPan();
  applyZoomTransform();
}

export function fitLightbox() {
  zoom.scale = 1;
  zoom.tx = 0;
  zoom.ty = 0;
  drag = null;
  elements.lbStage?.classList.remove('is-dragging');
  applyZoomTransform();
}

export function zoomLightboxIn() {
  const rect = elements.lbStage?.getBoundingClientRect();
  if (!rect) return;
  zoomAt(zoom.scale * 1.25, rect.left + rect.width / 2, rect.top + rect.height / 2);
}

export function zoomLightboxOut() {
  const rect = elements.lbStage?.getBoundingClientRect();
  if (!rect) return;
  zoomAt(zoom.scale / 1.25, rect.left + rect.width / 2, rect.top + rect.height / 2);
}

export function actualSizeLightbox() {
  const ratio = fitRatio();
  const rect = elements.lbStage?.getBoundingClientRect();
  if (!rect || !ratio) return;
  zoomAt(1 / ratio, rect.left + rect.width / 2, rect.top + rect.height / 2);
}

export function wasLightboxDrag() {
  return performance.now() - lastDragEndAt < 350;
}

function bindZoomEvents() {
  if (zoomBound) return;
  zoomBound = true;
  const stage = elements.lbStage;
  const img = elements.lbImg;
  if (!stage || !img) return;

  stage.addEventListener('wheel', (ev) => {
    if (elements.lightbox.hidden) return;
    ev.preventDefault();
    if (!ev.deltaY) return;
    const unit = ev.deltaMode === 1 ? 16 : (ev.deltaMode === 2 ? stage.clientHeight : 1);
    const factor = Math.exp(-ev.deltaY * unit * 0.0018);
    zoomAt(zoom.scale * factor, ev.clientX, ev.clientY);
  }, { passive: false });

  img.addEventListener('load', () => { fitLightbox(); });
  img.addEventListener('error', () => { if (elements.lbZoomLabel) elements.lbZoomLabel.textContent = '—'; });
  img.addEventListener('dragstart', (ev) => ev.preventDefault());

  stage.addEventListener('dblclick', (ev) => {
    if (elements.lightbox.hidden || ev.target.closest?.('.lightbox-zoom-bar')) return;
    ev.preventDefault();
    if (zoom.scale > 1.001) { fitLightbox(); return; }
    const target = Math.min(maxZoomScale(), Math.max(2.5, 1 / Math.max(fitRatio(), 0.01)));
    zoomAt(target, ev.clientX, ev.clientY);
  });

  stage.addEventListener('pointerdown', (ev) => {
    if (elements.lightbox.hidden || ev.button !== 0 || ev.target !== img) return;
    if (!canPan()) return;
    drag = { pointerId: ev.pointerId, startX: ev.clientX, startY: ev.clientY, tx: zoom.tx, ty: zoom.ty, moved: false };
    try { stage.setPointerCapture(ev.pointerId); } catch { /* 指针可能已释放 */ }
    stage.classList.add('is-dragging');
    ev.preventDefault();
  });

  stage.addEventListener('pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const dx = ev.clientX - drag.startX;
    const dy = ev.clientY - drag.startY;
    if (!drag.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) drag.moved = true;
    if (!drag.moved) return;
    zoom.tx = drag.tx + dx;
    zoom.ty = drag.ty + dy;
    clampPan();
    applyZoomTransform();
  });

  const endDrag = (ev) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const moved = drag.moved;
    drag = null;
    try { stage.releasePointerCapture(ev.pointerId); } catch { /* 已释放 */ }
    stage.classList.remove('is-dragging');
    if (moved) lastDragEndAt = performance.now();
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  elements.zoomInBtn?.addEventListener('click', zoomLightboxIn);
  elements.zoomOutBtn?.addEventListener('click', zoomLightboxOut);
  elements.zoomFitBtn?.addEventListener('click', fitLightbox);
  elements.zoomActualBtn?.addEventListener('click', actualSizeLightbox);

  window.addEventListener('resize', () => {
    if (elements.lightbox.hidden) return;
    clampPan();
    applyZoomTransform();
  });
}

export function initLightbox(hooks) {
  h = { ...h, ...hooks };
  bindZoomEvents();
}

function displayImageInfo(rawText) {
  const parsed = parseGenInfo(rawText);
  const parameterPairs = parseParameterPairs(parsed.parameters);
  const loraSummary = parseLoraCombos(parsed.positive);
  if (loraSummary) parameterPairs.unshift(['LoRA 使用情况', loraSummary]);
  renderMetadata({ ...parsed, parameterPairs });
}

export async function openImage(index) {
  if (index < 0 || index >= state.files.length) return;
  state.activeIndex = index;
  const file = currentFile();
  showLightbox(file, imageUrl(file), state.mode);
  fitLightbox();
  void loadInspectorForFile(file);
  void refreshLightboxLineage(file.fullpath);
  const checkSeq = ++favoriteCheckSeq;
  setFavoriteButton(Boolean(file.favorite));
  if (state.mode === 'album') {
    void isImageFavorite(file.fullpath)
      .then((fav) => {
        if (checkSeq !== favoriteCheckSeq || currentFile()?.fullpath !== file.fullpath) return;
        file.favorite = fav;
        updateCardFavorite(file.fullpath, fav);
        setFavoriteButton(fav);
      })
      .catch(() => {});
  }
  if (state.imageInfo.has(file.fullpath)) {
    displayImageInfo(state.imageInfo.get(file.fullpath));
    return;
  }
  try {
    const value = (await getImageInfo(file.fullpath)) || '（该图片没有可读取的生成参数）';
    state.imageInfo.set(file.fullpath, value);
    if (currentFile()?.fullpath === file.fullpath) displayImageInfo(value);
  } catch (error) {
    const message = `参数读取失败：${error.message}`;
    state.imageInfo.set(file.fullpath, message);
    if (currentFile()?.fullpath === file.fullpath) {
      renderMetadata({ positive: message, negative: '—', parameters: '—', parameterPairs: [['—', '']] });
    }
  }
}

export function moveSelection(delta) {
  if (!state.files.length || state.activeIndex < 0) return;
  void openImage((state.activeIndex + delta + state.files.length) % state.files.length);
}

// 当前图片被移出当前列表（移回收站 / 恢复 / 永久删除）后：刷新列表并停在同位置显示下一张；
// 若已是最后一张则回到前一张，列表为空时才关闭灯箱。
async function refreshAfterRemovingCurrent(index, previousCount, message) {
  const target = Math.max(1, Number(previousCount) || 1);
  if (typeof h.reloadImagesPreservingCount === 'function') await h.reloadImagesPreservingCount(target);
  else await h.loadImages();
  if (!state.files.length) {
    state.activeIndex = -1;
    hideLightbox();
  } else {
    const nextIndex = Math.min(Math.max(index, 0), state.files.length - 1);
    await openImage(nextIndex);
  }
  showToast(message);
}

export async function toggleFavoriteForCurrent() {
  const file = currentFile();
  if (!file) return;
  const targetPath = file.fullpath;
  const toggleSeq = ++favoriteCheckSeq;
  try {
    const result = await toggleFavorite(targetPath);
    const active = Number(result.is_remove) === 0;
    file.favorite = active;
    updateCardFavorite(targetPath, active);
    if (currentFile()?.fullpath !== targetPath || toggleSeq !== favoriteCheckSeq) return;
    setFavoriteButton(active);
    if (state.favoriteOnly && !active) {
      await refreshAfterRemovingCurrent(state.activeIndex, state.files.length, '已取消收藏');
      return;
    }
    showToast(active ? '已加入收藏' : '已取消收藏');
  } catch (error) {
    showToast(`收藏失败：${error.message}`);
  }
}

export async function moveToRecycle() {
  const file = currentFile();
  if (!file) return;
  if (!await askConfirm(`确定把「${file.name}」移到回收站吗？\n之后可在回收站中恢复原位置。`, '移到回收站', '移到回收站')) return;
  const index = state.activeIndex;
  const previousCount = state.files.length;
  elements.refreshBtn.disabled = true;
  elements.toRecycleBtn.disabled = true;
  try {
    const recycleDir = await getRecycleDirAsync();
    if (!recycleDir) throw new Error('回收站目录未初始化');
    await moveFiles([file.fullpath], recycleDir);
    await refreshOriginMap();
    state.imageInfo.delete(file.fullpath);
    await refreshAfterRemovingCurrent(index, previousCount, '已移到回收站，可在回收站恢复');
    await h.updateRecycleCount();
  } catch (error) {
    showToast(`移到回收站失败：${error.message}`);
  } finally {
    elements.toRecycleBtn.disabled = false;
    elements.refreshBtn.disabled = false;
  }
}

export async function restoreFile() {
  const file = currentFile();
  if (!file) return;
  const origin = getOriginMap().get(file.fullpath);
  if (!origin) {
    await refreshOriginMap();
  }
  const resolved = origin || getOriginMap().get(file.fullpath);
  if (!resolved) {
    showToast('找不到原路径记录，请手动移回原目录');
    return;
  }
  const parent = resolved.slice(0, resolved.lastIndexOf('\\'));
  if (!parent) {
    showToast('原路径记录无效，请手动处理');
    return;
  }
  if (!await askConfirm(`把「${file.name}」恢复到原位置？\n${resolved}`, '恢复原位置', '恢复')) return;
  const index = state.activeIndex;
  const previousCount = state.files.length;
  elements.refreshBtn.disabled = true;
  elements.restoreBtn.disabled = true;
  try {
    await moveFiles([file.fullpath], parent);
    await rebuildIndex();
    await refreshOriginMap();
    state.imageInfo.delete(file.fullpath);
    await refreshAfterRemovingCurrent(index, previousCount, '已恢复原位置');
    await h.updateRecycleCount();
  } catch (error) {
    showToast(`恢复失败：${error.message}`);
  } finally {
    elements.restoreBtn.disabled = false;
    elements.refreshBtn.disabled = false;
  }
}

export async function purgeFile() {
  const file = currentFile();
  if (!file) return;
  if (!await askConfirm(`永久删除「${file.name}」？此操作不可恢复。`, '永久删除', '下一步')) return;
  if (!await askConfirm(`再次确认：真的要从磁盘永久删除「${file.name}」吗？`, '再次确认', '永久删除')) return;
  const index = state.activeIndex;
  const previousCount = state.files.length;
  elements.refreshBtn.disabled = true;
  elements.purgeBtn.disabled = true;
  try {
    await deleteFiles([file.fullpath]);
    await refreshOriginMap();
    state.imageInfo.delete(file.fullpath);
    await rebuildIndex();
    await refreshAfterRemovingCurrent(index, previousCount, '已永久删除');
    await h.updateRecycleCount();
  } catch (error) {
    showToast(`永久删除失败：${error.message}`);
  } finally {
    elements.purgeBtn.disabled = false;
    elements.refreshBtn.disabled = false;
  }
}

export async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label}已复制`);
  } catch (error) {
    showToast(`复制失败：${error.message}`);
  }
}