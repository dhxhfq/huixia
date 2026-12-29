import { deleteCollection, getCollections, getFolders, getSmartAlbums, saveSmartAlbum, deleteSmartAlbum, updateCollection } from './api.js';
import { state } from './state.js';
import { h, clear } from './dom.js';
import { askConfirm, elements, showToast, STATUS_META, statusLabel } from './view.js';
import { showFormModal } from './modal.js';
import { collectFilterSnapshot, applyFilterSnapshot } from './search_controller.js';

const expandedPaths = new Set();
let hOut = { switchView: () => {}, loadImages: () => {} };

export function initSidebar(hooks) {
  hOut = { ...hOut, ...hooks };
  for (const btn of document.querySelectorAll('#sideNav .nav-item')) {
    if (!btn.dataset.view && !btn.dataset.action) continue;
    btn.addEventListener('click', () => {
      if (btn.dataset.action === 'refine') { if (hOut.openRefineTasks) hOut.openRefineTasks(); return; }
      if (btn.dataset.view) hOut.switchView(btn.dataset.view);
    });
  }
  document.getElementById('clearFolderBtn')?.addEventListener('click', () => {
    state.folder = '';
    hOut.loadImages();
    void loadFolderTree();
  });
  document.getElementById('refreshFoldersBtn')?.addEventListener('click', () => { void loadFolderTree(); void loadCollectionsList(); void loadSmartAlbumsList(); });
  document.getElementById('clearStatusSideBtn')?.addEventListener('click', () => { state.statuses = []; if (window.__refreshFilterWidgets) window.__refreshFilterWidgets(); void hOut.loadImages(); renderSideStatusList(); });
  document.getElementById('newCollectionBtn')?.addEventListener('click', () => { void createCollectionFlow(); });
  document.getElementById('saveSmartBtn')?.addEventListener('click', () => { void createSmartAlbumFlow(); });
}

export function highlightSideNav() {
  for (const btn of document.querySelectorAll('#sideNav .nav-item')) {
    const v = btn.dataset.view;
    if (!v) continue; // 非视图入口（如「细化任务」动作按钮）不参与高亮
    const active = v === state.view || (v === 'status' && state.statuses?.length > 0 && state.view === 'album');
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

function baseName(p) {
  const parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export async function loadFolderTree() {
  const host = elements.folderTree;
  if (!host) return;
  try {
    const data = await getFolders();
    clear(host);
    const roots = state.boundDirs || [];
    if (expandedPaths.size === 0) for (const r of roots) expandedPaths.add(r.replace(/[\\/]+$/, ''));

    const rootNodes = new Map();
    for (const r of roots) rootNodes.set(r.replace(/[\\/]+$/, ''), { path: r.replace(/[\\/]+$/, ''), label: baseName(r), children: new Map(), total: 0 });

    for (const row of data.folders || []) {
      const f = String(row.path).replace(/[\\/]+$/, '');
      let matchedRoot = null;
      for (const [rp] of rootNodes) {
        if (f.toLowerCase() === rp.toLowerCase() || f.toLowerCase().startsWith(rp.toLowerCase() + '\\')) { matchedRoot = rp; break; }
      }
      if (!matchedRoot) continue;
      let node = rootNodes.get(matchedRoot);
      node.total += row.count;
      const rel = f.length > matchedRoot.length ? f.slice(matchedRoot.length + 1) : '';
      if (!rel) continue;
      let curPath = matchedRoot;
      for (const seg of rel.split('\\')) {
        curPath = curPath + '\\' + seg;
        if (!node.children.has(seg)) node.children.set(seg, { path: curPath, label: seg, children: new Map(), total: 0 });
        node = node.children.get(seg);
        node.total += row.count;
      }
    }

    const renderNode = (node, depth) => {
      const hasKids = node.children.size > 0;
      const isOpen = expandedPaths.has(node.path);
      const selected = state.folder && state.folder.toLowerCase() === node.path.toLowerCase();
      const row = h('div', { class: `tree-node${selected ? ' selected' : ''}`, style: `padding-left:${Math.min(depth * 12, 48)}px;` },
        h('button', { class: 'tree-toggle', text: hasKids ? (isOpen ? '▾' : '▸') : '·', on: { click: () => { if (!hasKids) return; if (expandedPaths.has(node.path)) expandedPaths.delete(node.path); else expandedPaths.add(node.path); void loadFolderTree(); } } }),
        h('button', { class: 'tree-label', text: node.label, title: node.path, on: { click: () => selectFolder(node.path) } }),
        h('span', { class: 'count-pill', text: String(node.total) }));
      host.appendChild(row);
      if (hasKids && isOpen) {
        for (const child of [...node.children.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))) renderNode(child, depth + 1);
      }
    };

    for (const root of rootNodes.values()) renderNode(root, 0);
  } catch (e) {
    clear(host);
    host.appendChild(h('div', { class: 'module-card-meta', text: '目录读取失败：' + e.message }));
  }
}

function selectFolder(path) {
  state.folder = path;
  state.collectionId = null;
  state.collectionName = '';
  state.smartAlbumId = null; state.smartAlbumName = '';
  hOut.switchView('album', { keepFilters: true });
  void loadFolderTree();
  void loadSmartAlbumsList();
}

export async function loadCollectionsList() {
  const host = elements.collectionList;
  if (!host) return;
  try {
    const data = await getCollections();
    clear(host);
    if (!(data.collections || []).length) {
      host.appendChild(h('div', { class: 'module-card-meta', style: 'padding:2px 8px;', text: '还没有相册，点右上「＋新建」创建' }));
      return;
    }
    for (const c of data.collections) {
      const selected = state.collectionId === c.id;
      const row = h('div', { class: `col-item${selected ? ' selected' : ''}` },
        h('span', { style: 'width:16px;text-align:center;flex-shrink:0;font-size:12px;', text: '📁' }),
        h('button', { class: 'col-label', text: c.name, title: c.note || c.name, on: { click: () => { state.collectionId = c.id; state.collectionName = c.name; state.folder = ''; state.smartAlbumId = null; state.smartAlbumName = ''; hOut.switchView('album', { keepFilters: true }); void loadSmartAlbumsList(); } } }),
        h('span', { class: 'count-pill', text: String(c.count) }),
        h('button', { class: 'col-action', title: '重命名/编辑说明', text: '✎', on: { click: (e) => { e.stopPropagation(); void editCollectionFlow(c); } } }),
        h('button', { class: 'col-action', title: '删除虚拟相册', text: '×', on: { click: (e) => { e.stopPropagation(); void removeCollectionFlow(c); } } }));
      host.appendChild(row);
    }
  } catch (e) {
    clear(host);
    host.appendChild(h('div', { class: 'module-card-meta', text: e.message }));
  }
  void loadSmartAlbumsList();
}

// ---- 智能相册：保存的是筛选条件，点开时重新检索，图片增减后结果自动跟着变 ----
export async function loadSmartAlbumsList() {
  const host = elements.smartAlbumList;
  if (!host) return;
  try {
    const data = await getSmartAlbums();
    clear(host);
    const albums = data.albums || [];
    if (!albums.length) {
      host.appendChild(h('div', { class: 'module-card-meta', style: 'padding:2px 8px;', text: '把当前筛选条件存下来，比如「待精修的 2K 以上」。先调好筛选再点右上「＋存当前」' }));
      return;
    }
    for (const a of albums) {
      const selected = state.smartAlbumId === a.id;
      const row = h('div', { class: `col-item${selected ? ' selected' : ''}` },
        h('span', { style: 'width:16px;text-align:center;flex-shrink:0;font-size:12px;', text: '🔎' }),
        h('button', { class: 'col-label', text: a.name, title: '点击恢复这组筛选条件并动态检索', on: { click: () => openSmartAlbum(a) } }),
        h('button', { class: 'col-action', title: '重命名', text: '✎', on: { click: (e) => { e.stopPropagation(); void renameSmartAlbumFlow(a); } } }),
        h('button', { class: 'col-action', title: '删除智能相册', text: '×', on: { click: (e) => { e.stopPropagation(); void removeSmartAlbumFlow(a); } } }));
      host.appendChild(row);
    }
  } catch (e) {
    clear(host);
    host.appendChild(h('div', { class: 'module-card-meta', text: e.message }));
  }
}

function openSmartAlbum(a) {
  try {
    const snap = JSON.parse(a.query_json || '{}');
    applyFilterSnapshot(snap);
  } catch (e) { showToast('智能相册条件读取失败：' + e.message); return; }
  state.smartAlbumId = a.id; state.smartAlbumName = a.name;
  state.view = 'album';
  hOut.switchView('album', { keepFilters: true });
  void loadSmartAlbumsList();
  void loadCollectionsList();
  void loadFolderTree();
}

async function createSmartAlbumFlow() {
  const snap = collectFilterSnapshot();
  const vals = await showFormModal({
    title: '保存当前筛选为智能相册',
    tip: '只保存筛选条件（关键词、标签、状态、评分、日期、分辨率、文件夹、LoRA 等），不固定图片清单；以后图库新增或删除图片，相册结果会自动更新。',
    fields: [{ name: 'name', label: '智能相册名称', value: '', placeholder: '例如：2K 以上待精修' }],
    validate: (v) => (v.name.trim() ? '' : '名称不能为空'),
  });
  if (!vals) return;
  try {
    const res = await saveSmartAlbum({ name: vals.name.trim(), query: snap });
    state.smartAlbumId = res.id || null;
    state.smartAlbumName = vals.name.trim();
    showToast('智能相册已保存');
    await loadSmartAlbumsList();
  } catch (e) { showToast('保存失败：' + e.message); }
}

async function renameSmartAlbumFlow(a) {
  const vals = await showFormModal({
    title: '重命名智能相册',
    fields: [{ name: 'name', label: '名称', value: a.name }],
    validate: (v) => (v.name.trim() ? '' : '名称不能为空'),
  });
  if (!vals) return;
  try {
    await saveSmartAlbum({ id: a.id, name: vals.name.trim(), query: JSON.parse(a.query_json || '{}') });
    showToast('已重命名');
    await loadSmartAlbumsList();
  } catch (e) { showToast('重命名失败：' + e.message); }
}

async function removeSmartAlbumFlow(a) {
  if (!await askConfirm(`删除智能相册「${a.name}」？（只删除保存的筛选条件，不动任何图片）`, '删除智能相册', '删除')) return;
  try {
    await deleteSmartAlbum(a.id);
    if (state.smartAlbumId === a.id) { state.smartAlbumId = null; state.smartAlbumName = ''; }
    showToast('智能相册已删除');
    await loadSmartAlbumsList();
  } catch (e) { showToast('删除失败：' + e.message); }
}

export async function createCollectionFlow() {
  const values = await showFormModal({
    title: '新建虚拟相册',
    extraNote: '虚拟相册只在数据库里记录归集关系，不会移动或复制磁盘上的原图文件。',
    fields: [
      { name: 'name', label: '相册名称', value: '', placeholder: '例如：古风精选待修' },
      { name: 'note', label: '说明（可选）', type: 'textarea', value: '', placeholder: '给这组图片写点备注' },
    ],
    validate: (v) => (v.name.trim() ? '' : '相册名称不能为空'),
  });
  if (!values) return;
  try {
    const r = await import('./api.js').then((m) => m.createCollection(values.name.trim(), values.note));
    showToast('虚拟相册已创建');
    state.collectionId = r.id; state.collectionName = values.name.trim();
    await loadCollectionsList();
    hOut.switchView('album', { keepFilters: true });
  } catch (e) { showToast('创建失败：' + e.message); }
}

async function editCollectionFlow(c) {
  const values = await showFormModal({
    title: '编辑虚拟相册',
    fields: [
      { name: 'name', label: '相册名称', value: c.name },
      { name: 'note', label: '说明', type: 'textarea', value: c.note },
    ],
    validate: (v) => (v.name.trim() ? '' : '相册名称不能为空'),
  });
  if (!values) return;
  try {
    await updateCollection(c.id, values.name.trim(), values.note);
    if (state.collectionId === c.id) state.collectionName = values.name.trim();
    await loadCollectionsList();
  } catch (e) { showToast('保存失败：' + e.message); }
}

async function removeCollectionFlow(c) {
  if (!await askConfirm(`删除虚拟相册「${c.name}」？\n仅删除归集关系，不会删除磁盘上的任何图片。`, '删除虚拟相册', '删除')) return;
  try {
    await deleteCollection(c.id);
    if (state.collectionId === c.id) { state.collectionId = null; state.collectionName = ''; }
    showToast('虚拟相册已删除（图片文件未动）');
    await loadCollectionsList();
    void hOut.loadImages();
  } catch (e) { showToast('删除失败：' + e.message); }
}

export function renderSideStatusList() {
  const host = elements.sideStatusList;
  if (!host) return;
  clear(host);
  for (const s of STATUS_META.filter((x) => x.id > 0)) {
    const active = state.statuses.length === 1 && state.statuses[0] === s.id;
    host.appendChild(h('button', {
      class: `nav-item side-status-item${active ? ' active' : ''}`,
      title: `${s.label} — 处理方式：${s.hint}`,
      'aria-pressed': String(active),
      dataset: { status: String(s.id) },
      on: { click: () => { state.statuses = [s.id]; if (window.__refreshFilterWidgets) window.__refreshFilterWidgets(); hOut.switchView('status', { keepFilters: true }); } },
    },
      h('span', { class: 'side-status-main' }, h('span', { class: 'status-swatch', style: `background:${s.color}` }), s.label),
      h('span', { class: 'side-status-action', text: `→ ${s.action}` })));
  }
}
