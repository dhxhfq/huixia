import { getLoras, getLoraHeader, saveLoraMeta, thumbnailUrl } from './api.js';
import { h, clear, infoTip } from './dom.js';
import { elements, showToast } from './view.js';
import { showFormModal, openCustomModal } from './modal.js';
import { copyText } from './lightbox.js';

let items = [];
let filterMode = 'all';
let searchKw = '';
let hooks = { onOpenLoraImages: () => {} };

export function initLoraModule(outerHooks) {
  hooks = { ...hooks, ...outerHooks };
}

export async function loadLorasView() {
  const host = elements.lorasView;
  if (!host) return;
  clear(host);
  host.appendChild(h('div', { class: 'module-toolbar' }, h('span', { text: '正在加载本地 LoRA 库…', style: 'color:var(--muted);font-size:14px;' })));
  try {
    const data = await getLoras();
    items = data.loras || [];
    renderToolbarAndCards(host);
  } catch (e) {
    clear(host);
    host.appendChild(h('div', { class: 'empty-panel', text: 'LoRA 库加载失败：' + e.message }));
  }
}

function renderToolbarAndCards(host) {
  clear(host);
  const searchInput = h('input', {
    type: 'search', placeholder: '搜索名称 / 触发词 / 备注 / 标签', value: searchKw,
    class: 'search-input-wide', style: 'max-width:300px;',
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

  host.appendChild(h('div', { class: 'module-toolbar' },
    searchInput, modeSel,
    h('button', { class: 'button', text: '↻ 重新扫描', on: { click: () => void loadLorasView() } }),
    infoTip('封面优先使用库内代表图，也可在「编辑卡片」中指定本地图片。别名、触发词、备注和封面路径只保存在绘匣本地数据库，不会修改 .safetensors 权重文件。')));

  const gridHost = h('div', { class: 'module-grid' });
  host.appendChild(gridHost);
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

function renderCardsOnly(gridHost) {
  clear(gridHost);
  const list = filteredItems();
  if (!list.length) {
    gridHost.appendChild(h('div', { class: 'empty-panel', text: '没有匹配的 LoRA 记录' }));
    return;
  }
  for (const it of list) {
    const card = h('article', { class: 'module-card lora-card' });
    if (it.cover_path) {
      card.appendChild(h('img', { class: 'module-card-cover', src: thumbnailUrl({ fullpath: it.cover_path, date: '' }, 420), loading: 'lazy', alt: it.title }));
    } else {
      card.appendChild(h('div', { class: 'module-card-cover is-empty', text: '暂无本地代表图' }));
    }

    const body = h('div', { class: 'module-card-body' });
    body.appendChild(h('div', { class: 'module-card-badges' },
      h('span', { class: it.local_exists ? 'badge ok' : 'badge warn', text: it.local_exists ? `权重 ${it.size_mb}MB` : '缺权重文件' }),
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
