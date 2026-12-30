import {
  getLoras,
  getLoraHeader,
  saveLoraMeta,
  thumbnailUrl,
  deleteLoraFiles,
  openImageFolder,
} from './api.js';
import { h, clear, infoTip } from './dom.js';
import { askConfirm, elements, showToast } from './view.js';
import { showFormModal, openCustomModal } from './modal.js';
import { copyText } from './lightbox.js';
import { showContextMenu } from './context_menu.js';

let items = [];
let filterMode = 'all';
let searchKw = '';
let actionBusy = false;
const selectedPaths = new Set();
let selectionBarHost = null;
let hooks = { onOpenLoraImages: () => {} };

export function initLoraModule(outerHooks) {
  hooks = { ...hooks, ...outerHooks };
}

export async function loadLorasView() {
  const host = elements.lorasView;
  if (!host) return;
  clear(host);
  selectionBarHost = null;
  host.appendChild(h('div', { class: 'module-toolbar' }, h('span', { text: '正在加载本地 LoRA 库…', style: 'color:var(--muted);font-size:14px;' })));
  try {
    const data = await getLoras();
    items = data.loras || [];
    const available = new Set(items.flatMap((it) => {
      if (!it.local_exists) return [];
      return Array.isArray(it.file_paths) && it.file_paths.length ? it.file_paths : [it.file_path];
    }).filter(Boolean));
    for (const path of [...selectedPaths]) if (!available.has(path)) selectedPaths.delete(path);
    renderToolbarAndCards(host);
  } catch (e) {
    clear(host);
    selectionBarHost = null;
    host.appendChild(h('div', { class: 'empty-panel', text: 'LoRA 库加载失败：' + e.message }));
  }
}

function renderToolbarAndCards(host) {
  clear(host);
  const searchInput = h('input', {
    type: 'search', placeholder: '搜索名称 / 触发词 / 备注 / 标签', value: searchKw,
    class: 'search-input-wide lora-search',
    on: { input: (e) => { searchKw = e.target.value; renderCardsOnly(gridHost); } },
  });
  const modeSel = h('select', {
    on: { change: (e) => { filterMode = e.target.value; renderCardsOnly(gridHost); } },
  },
    h('option', { value: 'all', text: '全部（本地权重 + 图片提及）', selected: filterMode === 'all' }),
    h('option', { value: 'local', text: '只看本地已有权重文件', selected: filterMode === 'local' }),
    h('option', { value: 'missing', text: '只看本地缺权重的 LoRA', selected: filterMode === 'missing' }),
    h('option', { value: 'fav', text: '只看收藏的 LoRA', selected: filterMode === 'fav' }));
  modeSel.value = filterMode;

  const toolbar = h('div', { class: 'module-toolbar' },
    searchInput, modeSel,
    h('button', { class: 'button', text: '↻ 重新扫描', on: { click: () => void loadLorasView() } }),
    infoTip('封面优先使用库内代表图，也可在「编辑卡片」中指定本地图片。别名、触发词、备注和封面路径只保存在绘匣本地数据库，不会修改 .safetensors 权重文件。勾选或右键本地权重卡片只能删除 LoRA 权重文件本身（移入 Windows 系统回收站），不会删除任何已生成图片、缩略图、图片标签、使用统计或卡片备注。'));

  selectionBarHost = h('div', { class: 'lora-selection-host' });
  host.appendChild(h('div', { class: 'sticky-ops ops-inline lora-ops' }, toolbar, selectionBarHost));

  const gridHost = h('div', { class: 'module-grid' });
  host.appendChild(gridHost);
  gridHost.addEventListener('contextmenu', onLoraContextMenu);
  renderCardsOnly(gridHost);
}

function filteredItems() {
  const kw = searchKw.trim().toLowerCase();
  return items.filter((it) => {
    if (filterMode === 'local' && !it.local_exists) return false;
    if (filterMode === 'missing' && it.local_exists) return false;
    if (filterMode === 'fav' && !it.favorite) return false;
    if (!kw) return true;
    return `${it.title} ${it.key} ${it.file_name} ${it.trigger_words} ${it.notes} ${it.tags_text} ${it.header_note}`.toLowerCase().includes(kw);
  });
}

function selectedLoraItems() {
  return items.filter((it) => it.local_exists && it.file_path && selectedPaths.has(it.file_path));
}

function toggleSelection(path, gridHost) {
  if (!path || actionBusy) return;
  if (selectedPaths.has(path)) selectedPaths.delete(path);
  else selectedPaths.add(path);
  renderCardsOnly(gridHost);
}

function renderSelectionBar(gridHost) {
  if (!selectionBarHost) return;
  clear(selectionBarHost);
  const targets = selectedLoraItems();
  if (!targets.length) return;

  const visibleLocalPaths = filteredItems().filter((it) => it.local_exists && it.file_path).map((it) => it.file_path);
  const allVisibleSelected = visibleLocalPaths.length > 0 && visibleLocalPaths.every((p) => selectedPaths.has(p));

  selectionBarHost.appendChild(h('div', { class: 'batch-bar lora-batch-bar' },
    h('span', { class: 'batch-stat', text: `已选 ${targets.length} 个 LoRA` }),
    h('span', { class: 'toolbar-spacer' }),
    h('button', {
      class: 'button',
      text: allVisibleSelected ? '取消全选' : '全选当前结果',
      disabled: actionBusy || visibleLocalPaths.length === 0,
      on: {
        click: () => {
          if (allVisibleSelected) visibleLocalPaths.forEach((p) => selectedPaths.delete(p));
          else visibleLocalPaths.forEach((p) => selectedPaths.add(p));
          renderCardsOnly(gridHost);
        },
      },
    }),
    h('button', {
      class: 'button',
      text: '取消选择',
      disabled: actionBusy,
      on: {
        click: () => {
          selectedPaths.clear();
          renderCardsOnly(gridHost);
        },
      },
    }),
    h('button', {
      class: 'button danger',
      text: actionBusy ? '处理中…' : `删除权重（${targets.length}）`,
      disabled: actionBusy,
      on: { click: () => void deleteLoraTargets(targets) },
    })));
}

function renderCardsOnly(gridHost) {
  clear(gridHost);
  const list = filteredItems();
  if (!list.length) {
    gridHost.appendChild(h('div', { class: 'empty-panel', text: '没有匹配的 LoRA 记录' }));
    renderSelectionBar(gridHost);
    return;
  }
  for (const it of list) {
    const selected = Boolean(it.file_path && selectedPaths.has(it.file_path));
    const card = h('article', {
      class: `module-card lora-card${selected ? ' is-selected' : ''}`,
      'data-file-path': it.file_path || '',
    });

    const coverWrap = h('div', { class: 'module-card-cover-wrap' });
    if (it.cover_path) {
      coverWrap.appendChild(h('img', { class: 'module-card-cover', src: thumbnailUrl({ fullpath: it.cover_path, date: '' }, 420), loading: 'lazy', alt: it.title }));
    } else {
      coverWrap.appendChild(h('div', { class: 'module-card-cover is-empty', text: '暂无本地代表图' }));
    }
    if (it.local_exists && it.file_path) {
      const checkbox = h('input', {
        type: 'checkbox',
        checked: selected,
        'aria-label': `选择 ${it.title}`,
        on: {
          click: (e) => e.stopPropagation(),
          change: () => toggleSelection(it.file_path, gridHost),
        },
      });
      coverWrap.appendChild(h('label', { class: 'lora-select-check', title: '勾选后可批量删除 LoRA 权重（不影响已生成图片）' }, checkbox));
    }
    card.appendChild(coverWrap);

    const body = h('div', { class: 'module-card-body' });
    body.appendChild(h('div', { class: 'module-card-badges' },
      h('span', { class: it.local_exists ? 'badge ok' : 'badge warn', text: it.local_exists ? `权重 ${it.size_mb}MB` : '缺权重文件' }),
      it.local_exists ? null : infoTip('本地 LoRA 目录中未找到该权重文件（可能已被移走或删除）。卡片仅保留历史用图、标签与备注，不影响已生成图片；补回同名 .safetensors 后可恢复本地权重。'),
      h('span', { class: 'badge info', text: `${it.usage_count} 张用图` }),
      it.favorite ? h('span', { class: 'badge ai', text: '♥ 收藏' }) : null));
    body.appendChild(h('h3', { class: 'module-card-title', text: it.title }));

    const summary = it.notes
      || (it.trigger_words ? `触发词：${it.trigger_words}` : '')
      || it.header_note
      || '暂无使用备注，可在编辑中补充触发词与心得。';
    body.appendChild(h('p', { class: 'module-card-desc', text: summary }));

    const actions = h('div', { class: 'module-card-actions lora-actions' });
    actions.appendChild(h('button', {
      class: 'button', text: '查看用图', disabled: it.usage_count === 0,
      'aria-label': it.usage_count ? `查看使用 ${it.title} 的图片` : '库内暂无使用记录',
      on: { click: () => hooks.onOpenLoraImages(it.key) },
    }));
    actions.appendChild(h('button', { class: 'button', text: '编辑卡片', on: { click: () => void editLoraCard(it) } }));
    actions.appendChild(h('button', {
      class: 'button',
      text: '权重详情',
      disabled: !it.local_exists,
      'aria-label': it.local_exists ? '读取本地权重文件头信息' : '未找到本地权重文件，无法读取文件头',
      on: { click: () => void showHeaderMeta(it) },
    }));
    actions.appendChild(h('button', {
      class: 'button',
      text: '复制文件名',
      disabled: !it.file_name,
      'aria-label': it.file_name ? '复制 ComfyUI 使用的权重文件名' : '暂无权重文件名',
      on: { click: () => void copyText(it.file_name, '权重文件名') },
    }));
    body.appendChild(actions);
    card.appendChild(body);
    gridHost.appendChild(card);
  }
  renderSelectionBar(gridHost);
}

function onLoraContextMenu(event) {
  const cardEl = event.target?.closest?.('.lora-card[data-file-path]');
  if (!cardEl) return;
  const path = cardEl.dataset.filePath;
  const target = items.find((it) => it.file_path === path && it.local_exists);
  if (!target) return;

  event.preventDefault();
  event.stopPropagation();
  const gridHost = elements.lorasView?.querySelector('.module-grid');
  if (!selectedPaths.has(path)) {
    selectedPaths.clear();
    selectedPaths.add(path);
    if (gridHost) renderCardsOnly(gridHost);
  }
  const targets = selectedLoraItems();
  showContextMenu(event.clientX, event.clientY, buildLoraMenuItems(targets), 'LoRA 操作菜单');
}

function buildLoraMenuItems(targets) {
  const multi = targets.length > 1;
  const first = targets[0];
  const menuItems = [{
    header: multi ? `已选 ${targets.length} 个 LoRA` : first.file_name,
    title: multi ? `${targets.length} 个本地权重文件` : first.file_path,
  }];
  if (!multi) {
    menuItems.push({ label: '打开所在文件夹', action: () => openLoraFolder(first) });
  }
  menuItems.push({ separator: true });
  menuItems.push({
    label: multi ? `仅删除 ${targets.length} 个 LoRA 权重（移入系统回收站）` : '仅删除 LoRA 权重（移入系统回收站）',
    danger: true,
    action: () => void deleteLoraTargets(targets),
  });
  return menuItems;
}

async function openLoraFolder(it) {
  try {
    await openImageFolder(it.file_path);
  } catch (e) {
    showToast(`打开文件夹失败：${e.message}`);
  }
}

function loraFilePaths(it) {
  if (Array.isArray(it.file_paths) && it.file_paths.length) return [...new Set(it.file_paths.filter(Boolean))];
  return it.file_path ? [it.file_path] : [];
}

async function deleteLoraTargets(targets) {
  if (actionBusy || !targets.length) return;
  const paths = [...new Set(targets.flatMap(loraFilePaths))];
  if (!paths.length) return;
  if (paths.length > 100) {
    showToast('单次最多删除 100 个权重文件，请减少选择或分批处理');
    return;
  }

  actionBusy = true;
  const gridHost = elements.lorasView?.querySelector('.module-grid');
  if (gridHost) renderSelectionBar(gridHost);
  try {
    // 协议第一步：服务端预检（confirmed=false）。只校验路径与文件，不删除任何内容。
    const preview = await deleteLoraFiles(paths, false);
    const previewFiles = Array.isArray(preview?.files) ? preview.files : [];
    if (!preview?.requires_confirm || previewFiles.length === 0) {
      throw new Error('服务端未返回待删除权重清单');
    }

    const previewPaths = previewFiles.map((f) => f.path);
    const totalMb = (previewFiles.reduce((sum, f) => sum + Number(f.size || 0), 0) / 1024 / 1024).toFixed(1);
    const previewNames = previewFiles.slice(0, 5).map((f) => `· ${f.name}`).join('\n');
    const moreCount = previewFiles.length - Math.min(5, previewFiles.length);
    const fileText = previewNames + (moreCount > 0 ? `\n· 另有 ${moreCount} 个文件…` : '');
    const message = [
      `仅删除本地 LoRA 权重文件（.safetensors），不会删除任何已生成图片、缩略图、图片标签、使用统计或卡片备注。`,
      `若该 LoRA 仍被图片或卡片引用，卡片会保留为「缺权重文件」历史记录，用图与备注仍可查看。`,
      '',
      `待删除 ${previewFiles.length} 个权重文件：`,
      fileText,
      `合计约 ${totalMb} MB。`,
      '',
      '文件会移入 Windows 系统回收站，可在系统回收站中还原。',
    ].join('\n');

    // 协议第二步：用户确认后才带 confirmed=true 真正提交删除。
    if (!await askConfirm(message, `仅删除 LoRA 权重（${previewFiles.length} 个文件）`, `移入系统回收站（${previewFiles.length}）`)) return;

    const res = await deleteLoraFiles(previewPaths, true);
    const errors = Array.isArray(res.errors) ? res.errors : [];
    selectedPaths.clear();
    if (errors.length) {
      showToast(`已仅移入系统回收站 ${Number(res.deleted_count || 0)} 个，${errors.length} 个失败：${errors[0]}`);
    } else {
      showToast(`已仅将 ${Number(res.deleted_count || previewPaths.length)} 个 LoRA 权重文件移入 Windows 系统回收站；已生成图片和历史记录保留，被引用的卡片会显示为「缺权重文件」`);
    }
    await loadLorasView();
  } catch (e) {
    showToast(`删除 LoRA 权重失败：${e.message}`);
  } finally {
    actionBusy = false;
    if (gridHost && document.body.contains(gridHost)) renderSelectionBar(gridHost);
  }
}

async function editLoraCard(it) {
  const vals = await showFormModal({
    title: `编辑 LoRA 卡片：${it.key}`,
    extraNote: '以下内容只保存在管理系统的本地数据库中，不会改动 .safetensors 模型权重。',
    fields: [
      { name: 'alias', label: '显示别名（留空则显示原文件名）', value: it.alias },
      { name: 'trigger_words', label: '触发词（调用提示词时参考）', type: 'textarea', rows: 2, value: it.trigger_words, placeholder: '例如：ink wash, flowing robes' },
      { name: 'notes', label: '个人备注（推荐强度/适用场景/使用心得）', type: 'textarea', rows: 3, value: it.notes },
      { name: 'tags_text', label: '管理标签（逗号分隔，方便搜索）', value: it.tags_text, placeholder: '古风, 水墨, 人物' },
      { name: 'cover_path', label: '自定义封面图片完整路径（可选，留空自动选代表图）', value: '', placeholder: '留空自动使用库内最高评分代表图' },
      { name: 'favorite', label: '收藏此 LoRA', type: 'select', value: it.favorite ? '1' : '0', options: [{ value: '0', label: '普通' }, { value: '1', label: '♥ 收藏' }] },
    ],
  });
  if (!vals) return;
  try {
    await saveLoraMeta({
      key: it.key, alias: vals.alias, trigger_words: vals.trigger_words, notes: vals.notes,
      tags_text: vals.tags_text, cover_path: vals.cover_path.trim(), favorite: vals.favorite === '1',
    });
    showToast('LoRA 卡片信息已保存');
    await loadLorasView();
  } catch (e) { showToast('保存失败：' + e.message); }
}

async function showHeaderMeta(it) {
  try {
    const r = await getLoraHeader(it.file_path);
    const entries = Object.entries(r.metadata || {});
    openCustomModal(`权重文件头信息：${it.file_name}`, (box) => {
      box.appendChild(h('p', { class: 'modal-note', text: '以下是 .safetensors 文件头里自带的训练/合并元数据（只读展示，未做任何修改）。常见字段 note/source_version/merged_from 记录了合并与低秩压缩来源。' }));
      const list = h('div', { class: 'meta-kv-list' });
      if (!entries.length) list.appendChild(h('div', { text: '该文件头没有额外 __metadata__ 信息。' }));
      for (const [k, v] of entries) list.appendChild(h('div', null, h('strong', { text: k + '：' }), h('span', { text: String(v) })));
      box.appendChild(list);
    });
  } catch (e) { showToast('读取头信息失败：' + e.message); }
}
