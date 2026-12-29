import { getRecycleOrigins } from './api.js';

export const PAGE_SIZE = 200;

export const state = {
  files: [], total: 0, hasMore: false, activeIndex: -1, imageInfo: new Map(),
  tagFilters: [], mode: 'album', view: 'album', recycleOrigin: null,
  favoriteOnly: false, groupByLora: false, groupBy: '', batchMode: false,
  selectedPaths: new Set(), groups: null,
  boundDirs: [], folder: '', collectionId: null, collectionName: '',
  andTagIds: [], notTagIds: [], tagChips: [],
  statuses: [], ratings: [], dateFrom: '', dateTo: '', minPixels: 0,
  sort: 'newest', viewMode: 'grid',
  archHashFilter: '', promptHashFilter: '', loraNameFilter: '', loraFilterId: '',
  smartAlbumId: null, smartAlbumName: '',
  thumbSize: 210,
  focusMode: false,
  appVersion: '',
};

export const uiHooks = {
  openComfyDialog: null,
  openCompare: null,
  exportCleanFiles: null,
  copyWorkflowJson: null,
  openRefineDialog: null,
  openRefineTasks: null,
};

export const currentFile = () => state.files[state.activeIndex] || null;

// 回收站原路径映射：以「回收站内完整路径」为 key，数据来自服务端 gallery.db（重启/换端口不丢）
export function getOriginMap() {
  if (!state.recycleOrigin) state.recycleOrigin = new Map();
  return state.recycleOrigin;
}

export async function refreshOriginMap() {
  try {
    const res = await getRecycleOrigins();
    const map = new Map();
    for (const item of res.origins || []) map.set(item.recycle_path, item.origin_path);
    state.recycleOrigin = map;
  } catch { /* 读取失败保留现有缓存 */ }
  return getOriginMap();
}