import { deleteFiles, getImageInfo, getRecycleDirAsync, imageUrl, isImageFavorite, moveFiles, rebuildIndex, toggleFavorite } from './api.js';
import { parseGenInfo, parseParameterPairs } from './metadata.js';
import { askConfirm, elements, hideLightbox, renderMetadata, setFavoriteButton, showLightbox, showToast } from './view.js';
import { currentFile, getOriginMap, refreshOriginMap, state } from './state.js';
import { loadInspectorForFile } from './inspector.js';

let h = { loadImages: async () => {}, updateRecycleCount: async () => {} };

export function initLightbox(hooks) {
  h = { ...h, ...hooks };
}

function displayImageInfo(rawText) {
  const parsed = parseGenInfo(rawText);
  renderMetadata({ ...parsed, parameterPairs: parseParameterPairs(parsed.parameters) });
}

export async function openImage(index) {
  if (index < 0 || index >= state.files.length) return;
  state.activeIndex = index;
  const file = currentFile();
  showLightbox(file, imageUrl(file), state.mode);
  void loadInspectorForFile(file);
  setFavoriteButton(false);
  if (state.mode === 'album') {
    void isImageFavorite(file.fullpath)
      .then((fav) => { if (currentFile()?.fullpath === file.fullpath) setFavoriteButton(fav); })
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

export async function toggleFavoriteForCurrent() {
  const file = currentFile();
  if (!file) return;
  try {
    const result = await toggleFavorite(file.fullpath);
    const active = Number(result.is_remove) === 0;
    setFavoriteButton(active);
    showToast(active ? '已加入收藏' : '已取消收藏');
    if (state.favoriteOnly && !active) void h.loadImages();
  } catch (error) {
    showToast(`收藏失败：${error.message}`);
  }
}

export async function moveToRecycle() {
  const file = currentFile();
  if (!file) return;
  if (!await askConfirm(`确定把「${file.name}」移到回收站吗？\n之后可在回收站中恢复原位置。`, '移到回收站', '移到回收站')) return;
  elements.refreshBtn.disabled = true;
  elements.toRecycleBtn.disabled = true;
  try {
    const recycleDir = await getRecycleDirAsync();
    if (!recycleDir) throw new Error('回收站目录未初始化');
    await moveFiles([file.fullpath], recycleDir);
    await refreshOriginMap();
    state.imageInfo.delete(file.fullpath);
    hideLightbox();
    showToast('已移到回收站，可在回收站恢复');
    await h.loadImages();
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
  elements.refreshBtn.disabled = true;
  elements.restoreBtn.disabled = true;
  try {
    await moveFiles([file.fullpath], parent);
    await rebuildIndex();
    await refreshOriginMap();
    state.imageInfo.delete(file.fullpath);
    hideLightbox();
    showToast('已恢复原位置');
    await h.loadImages();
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
  elements.refreshBtn.disabled = true;
  elements.purgeBtn.disabled = true;
  try {
    await deleteFiles([file.fullpath]);
    await refreshOriginMap();
    state.imageInfo.delete(file.fullpath);
    hideLightbox();
    await rebuildIndex();
    showToast('已永久删除');
    await h.loadImages();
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
