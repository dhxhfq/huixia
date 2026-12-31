export const API_BASE = '/infinite_image_browsing';
let recycleDirCache = '';
function setRecycleDir(dir) { recycleDirCache = String(dir || '').replace(/[\\/]+$/, ''); }

export function getRecycleDirSync() { return recycleDirCache; }

export async function getRecycleDirAsync() {
  if (!recycleDirCache) await getPrefs().catch(() => null);
  return recycleDirCache;
}
export const FAVORITE_TAG_ID = 1;

let boundDirs = [];

export function getBoundDirs() { return [...boundDirs]; }
export function setBoundDirsCache(dirs) { if (Array.isArray(dirs) && dirs.length) boundDirs = [...dirs]; }

export async function getScanDirs() {
  try {
    const response = await request('/global_setting');
    const data = await response.json();
    const paths = (data.extra_paths || [])
      .filter((item) => item && item.path && (!Array.isArray(item.types) || item.types.some((t) => ['scanned', 'scanned-fixed', 'walk'].includes(t))))
      .map((item) => item.path);
    if (paths.length) setBoundDirsCache(paths);
  } catch { /* 读取失败沿用缓存 */ }
  return getBoundDirs();
}

const FILTERABLE_TAG_TYPES = Object.freeze({
  Model: '模型', lora: 'LoRA', Sampler: '采样器', size: '尺寸', user_tag: '自定义标签',
});

async function request(path, { method = 'GET', params, body } = {}) {
  const url = new URL(API_BASE + path, window.location.origin);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
  }
  const options = { method };
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(url, options);
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  return response;
}

export async function searchAdvanced(body) {
  return (await request('/api/search', { method: 'POST', body })).json();
}

export async function getGroupedSearch(body, groupBy) {
  return (await request('/api/grouped_search', { method: 'POST', body: { ...body, group_by: groupBy } })).json();
}

export async function getFilterTags() {
  const response = await request('/db/basic_info');
  const data = await response.json();
  const tags = (data.tags || [])
    .filter((tag) => FILTERABLE_TAG_TYPES[tag.type] && Number(tag.count) > 0)
    .map((tag) => ({
      id: Number(tag.id), name: String(tag.name), count: Number(tag.count),
      type: tag.type, typeLabel: FILTERABLE_TAG_TYPES[tag.type],
    }));
  const typeOrder = Object.keys(FILTERABLE_TAG_TYPES);
  tags.sort((a, b) => typeOrder.indexOf(a.type) - typeOrder.indexOf(b.type)
    || b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
  return tags;
}

export function thumbnailUrl(file, size = 256) {
  const params = new URLSearchParams({ path: file.fullpath, t: file.date || '', size: `${size}x${size}` });
  return `${API_BASE}/image-thumbnail?${params}`;
}

export function imageUrl(file) {
  const params = new URLSearchParams({ path: file.fullpath, t: String(Date.now()) });
  return `${API_BASE}/file?${params}`;
}

export async function getImageInfo(path) {
  return (await request('/image_geninfo', { params: { path } })).text();
}

export async function rebuildIndex() { await request('/db/rebuild_index', { method: 'POST' }); }
export async function updateImageData() { await request('/db/update_image_data', { method: 'POST' }); }
export const getSyncStatus = async () => (await request('/api/sync/status')).json();

export async function openImageFile(path) { await request('/open_with_default_app', { method: 'POST', body: { path } }); }
export async function openImageFolder(path) { await request('/open_folder', { method: 'POST', body: { path } }); }

export async function listRecycleFiles() {
  const recycleDir = await getRecycleDirAsync();
  if (!recycleDir) return [];
  const response = await request('/files', { params: { folder_path: recycleDir } });
  const data = await response.json();
  return (data.files || []).filter((file) => file.type === 'file');
}

export async function moveFiles(filePaths, dest, { continueOnError = false, throwOnError = true } = {}) {
  const response = await request('/move_files', {
    method: 'POST',
    body: { file_paths: filePaths, dest, create_dest_folder: true, continue_on_error: continueOnError },
  });
  const data = await response.json();
  if (throwOnError && Array.isArray(data.errors) && data.errors.length) throw new Error(data.errors.join('；'));
  return data;
}

export async function getVersion() { return (await request('/api/version')).json(); }
export async function getPrefs() {
  const data = await (await request('/api/prefs')).json();
  if (data?.recycle_dir) setRecycleDir(data.recycle_dir);
  return data;
}
export async function savePrefs(prefs) { return (await request('/api/prefs', { method: 'POST', body: prefs })).json(); }
export async function getRecycleOrigins() { return (await request('/api/recycle/origins')).json(); }

export async function deleteFiles(filePaths) {
  return (await request('/delete_files', { method: 'POST', body: { file_paths: filePaths } })).json();
}

export async function isImageFavorite(path) {
  const tags = await (await request('/db/img_selected_custom_tag', { params: { path } })).json();
  return Array.isArray(tags) && tags.some((tag) => Number(tag.id) === FAVORITE_TAG_ID || tag.name === 'like');
}

export async function toggleFavorite(path) {
  return (await request('/db/toggle_custom_tag_to_img', { method: 'POST', body: { img_path: path, tag_id: FAVORITE_TAG_ID } })).json();
}

export const getFolders = async () => (await request('/api/folders')).json();
export const getAssetDetail = async (path) => (await request('/api/asset_detail', { params: { path } })).json();
export const saveAssetMeta = async (body) => (await request('/api/asset_meta', { method: 'POST', body })).json();
export const batchUserTags = async (paths, tag, op) => (await request('/api/user_tags/batch', { method: 'POST', body: { paths, tag, op } })).json();
export const batchFavorites = async (paths, op) => (await request('/api/favorites/batch', { method: 'POST', body: { paths, op } })).json();
export const getCollections = async () => (await request('/api/collections')).json();
export const createCollection = async (name, note) => (await request('/api/collections/create', { method: 'POST', body: { name, note } })).json();
export const updateCollection = async (id, name, note) => (await request('/api/collections/update', { method: 'POST', body: { id, name, note } })).json();
export const deleteCollection = async (id) => (await request('/api/collections/delete', { method: 'POST', body: { id } })).json();
export const modifyCollectionItems = async (collectionId, paths, op) => (await request('/api/collections/items', { method: 'POST', body: { collection_id: collectionId, paths, op } })).json();
export const setBoundDir = async (path, op) => (await request('/api/settings/bound_dirs', { method: 'POST', body: { path, op } })).json();
export const getLoras = async () => (await request('/api/loras')).json();
export const saveLoraMeta = async (body) => (await request('/api/loras/save', { method: 'POST', body })).json();
export const getLoraHeader = async (path) => (await request('/api/loras/header', { params: { path } })).json();
// 默认只做预检（confirmed=false），避免任何调用方漏传确认标记就直接删除；真正删除必须显式传 true。
export const deleteLoraFiles = async (paths, confirmed = false) =>
  (await request('/api/loras/delete', { method: 'POST', body: { paths, confirmed } })).json();
export const getAnalytics = async () => (await request('/api/analytics')).json();
export const getRecipes = async (keyword = '', favoriteOnly = false, offset = 0, limit = 200) => (await request('/api/recipes', { params: { keyword, favorite_only: favoriteOnly ? 'true' : 'false', offset, limit } })).json();
export const getRecipe = async (id) => (await request('/api/recipes/get', { params: { id } })).json();
export const createRecipe = async (body) => (await request('/api/recipes/create', { method: 'POST', body })).json();
export const updateRecipe = async (body) => (await request('/api/recipes/update', { method: 'POST', body })).json();
export const deleteRecipe = async (id) => (await request('/api/recipes/delete', { method: 'POST', body: { id } })).json();
export const createRecipeFromImage = async (path, title) => (await request('/api/recipes/from_image', { method: 'POST', body: { path, title } })).json();
export const importRecipesJson = async (jsonText) => (await request('/api/recipes/import', { method: 'POST', body: { json_text: jsonText } })).json();
export const exportRecipesToFolder = async (dir = '') => (await request('/api/recipes/export_file', { method: 'POST', params: { dir } })).json();
export const getSnippets = async (category = '') => (await request('/api/snippets', { params: { category } })).json();
export const addSnippet = async (category, title, content) => (await request('/api/snippets/add', { method: 'POST', body: { category, title, content } })).json();
export const deleteSnippet = async (id) => (await request('/api/snippets/delete', { method: 'POST', body: { id } })).json();
export const getWorkflowDetail = async (path) => (await request('/api/workflow', { params: { path } })).json();
export const exportWorkflowJson = async (body) => (await request('/api/workflow/export', { method: 'POST', body })).json();
export const exportCleanImages = async (paths, dir = '') => (await request('/api/export/clean', { method: 'POST', body: { paths, dir } })).json();
export const getExportDefaults = async () => (await request('/api/export/defaults')).json();
export const getComfyStatus = async () => (await request('/api/comfy/status')).json();
export const getComfyService = async () => (await request('/api/comfy/service')).json();
export const detectComfyService = async () => (await request('/api/comfy/detect')).json();
export const saveComfyServiceConfig = async (body) => (await request('/api/comfy/config', { method: 'POST', body })).json();
export const startComfyService = async (body = {}) => (await request('/api/comfy/start', { method: 'POST', body })).json();
export const stopComfyService = async (force = false) => (await request('/api/comfy/stop', { method: 'POST', body: { force } })).json();
export const saveComfySettings = async (origin) => (await request('/api/comfy/settings', { method: 'POST', body: { origin } })).json();
export const prepareComfy = async (body) => (await request('/api/comfy/prepare', { method: 'POST', body })).json();
export const submitComfyQueue = async (body) => (await request('/api/comfy/queue', { method: 'POST', body })).json();
export const getComfyJobs = async () => (await request('/api/comfy/jobs')).json();

// ---- ComfyUI 细化闭环（img2img / 放大） ----
export const getRefineOptions = async (path) => (await request('/api/refine/options', { params: { path } })).json();
export const prepareRefine = async (body) => (await request('/api/refine/prepare', { method: 'POST', body })).json();
export const queueRefine = async (body) => (await request('/api/refine/queue', { method: 'POST', body })).json();
export const getRefineJobs = async (limit = 30) => (await request('/api/refine/jobs', { params: { limit } })).json();
export const cancelRefineJob = async (id) => (await request('/api/refine/jobs/cancel', { method: 'POST', body: { id } })).json();
export const retryRefineJob = async (id) => (await request('/api/refine/jobs/retry', { method: 'POST', body: { id } })).json();
export const ackRefineJobs = async (ids) => (await request('/api/refine/jobs/ack', { method: 'POST', body: { ids } })).json();
export const getRefineLineage = async (path) => (await request('/api/refine/lineage', { params: { path } })).json();

// ---- 整理 / 效率新接口（v1.5.0） ----
export const getDuplicates = async (threshold = 8) => (await request('/api/duplicates', { params: { threshold } })).json();
export const scanDuplicates = async () => (await request('/api/duplicates/scan', { method: 'POST', body: {} })).json();
export const getDuplicateStatus = async () => (await request('/api/duplicates/status')).json();
// 忽略 / 取消忽略一组（误报不再提示）；服务端只记录组签名，不动任何图片。
export const ignoreDuplicateGroup = async (paths, kind = '') => (await request('/api/duplicates/ignore', { method: 'POST', body: { paths, kind } })).json();
export const unignoreDuplicateGroup = async (paths) => (await request('/api/duplicates/unignore', { method: 'POST', body: { paths } })).json();

export const getRefinePresets = async () => (await request('/api/refine/presets')).json();
export const saveRefinePreset = async (payload) => (await request('/api/refine/presets/save', { method: 'POST', body: payload })).json();
export const deleteRefinePreset = async (id) => (await request('/api/refine/presets/delete', { method: 'POST', body: { id } })).json();
export const getRefineQueueDetail = async () => (await request('/api/refine/queue_detail')).json();
export const batchQueueRefine = async (payload) => (await request('/api/refine/batch_queue', { method: 'POST', body: payload })).json();

export const getSmartAlbums = async () => (await request('/api/smart_albums')).json();
export const saveSmartAlbum = async (payload) => (await request('/api/smart_albums/save', { method: 'POST', body: payload })).json();
export const deleteSmartAlbum = async (id) => (await request('/api/smart_albums/delete', { method: 'POST', body: { id } })).json();

export const getModelHealth = async () => (await request('/api/health/models')).json();
