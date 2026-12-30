import {
  getRecipes, createRecipe, updateRecipe, deleteRecipe, createRecipeFromImage,
  importRecipesJson, exportRecipesToFolder, getSnippets, addSnippet, deleteSnippet,
  thumbnailUrl, getImageInfo, openImageFolder,
} from './api.js';
import { h, clear } from './dom.js';
import { elements, askConfirm, showToast } from './view.js';
import { showFormModal, openCustomModal } from './modal.js';
import { copyText } from './lightbox.js';
import { state, uiHooks } from './state.js';

let tab = 'recipes';
let kw = '';
let favOnly = false;
let snippetsCache = [];
let snippetCat = '';
let composerText = '';
let hooks = {};

export function initRecipeModule(outerHooks) {
  hooks = outerHooks || {};
}

export async function loadRecipesView() {
  const host = elements.recipesView;
  if (!host) return;
  clear(host);
  const stickyOps = h('div', { class: 'sticky-ops' });
  stickyOps.appendChild(h('div', { class: 'snippet-cat-tabs' },
    h('button', { class: `button${tab === 'recipes' ? ' button-primary' : ''}`, text: '配方库（提示词+参数+LoRA）', on: { click: () => { tab = 'recipes'; void loadRecipesView(); } } }),
    h('button', { class: `button${tab === 'snippets' ? ' button-primary' : ''}`, text: '提示词片段拼接', on: { click: () => { tab = 'snippets'; void loadRecipesView(); } } })));
  host.appendChild(stickyOps);
  const content = h('div', { class: 'recipes-content' });
  host.appendChild(content);

  if (tab === 'recipes') await renderRecipesTab(content, stickyOps);
  else await renderSnippetsTab(content, stickyOps);
}

async function renderRecipesTab(host, stickyHost) {
  const toolbar = h('div', { class: 'module-toolbar' },
    h('input', {
      type: 'search', class: 'search-input-wide', style: 'max-width:280px;', placeholder: '搜索配方名 / 提示词 / LoRA / 备注', value: kw,
      on: { input: (e) => { kw = e.target.value; debounceReload(); }, onkeydown: (e) => { if (e.key === 'Enter') void loadRecipesView(); } },
    }),
    h('button', { class: `button${favOnly ? ' button-primary' : ''}`, text: favOnly ? '♥ 只看收藏（已开）' : '只看收藏配方', on: { click: () => { favOnly = !favOnly; void loadRecipesView(); } } }),
    h('button', { class: 'button button-primary', text: '＋新建配方', on: { click: () => void editRecipeFlow(null) } }),
    h('button', { class: 'button', text: '导入 JSON', on: { click: () => triggerImportFile() } }),
    h('button', { class: 'button', text: '导出全部到文件夹', on: { click: () => void exportAllFlow() } }));
  stickyHost.appendChild(toolbar);

  const grid = h('div', { class: 'module-grid' }, h('div', { class: 'module-card-meta', text: '正在加载配方…' }));
  host.appendChild(grid);

  try {
    const res = await getRecipes(kw, favOnly, 0, 200);
    clear(grid);
    const items = res.recipes || [];
    if (!items.length) {
      grid.appendChild(h('div', { class: 'empty-panel', text: '还没有保存的配方。\n在灯箱里点「存为配方」可以把当前图片的提示词、LoRA、参数和工作流整套存下来。' }));
      return;
    }
    for (const r of items) grid.appendChild(buildRecipeCard(r));
  } catch (e) {
    clear(grid);
    grid.appendChild(h('div', { class: 'empty-panel', text: '配方加载失败：' + e.message }));
  }
}

let kwTimer = null;
function debounceReload() {
  clearTimeout(kwTimer);
  kwTimer = setTimeout(() => { void loadRecipesView(); }, 350);
}

function parseLoras(r) {
  try { const arr = JSON.parse(r.loras_json || '[]'); return Array.isArray(arr) ? arr : []; } catch { return []; }
}
function parseParams(r) {
  try { const o = JSON.parse(r.params_json || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
}

// 配方变量占位符：提示词里写 {{主题}} / {{风格}}，出图前弹出填写框替换，不改动原配方
function extractRecipeVars(r) {
  const vars = [];
  const seen = new Set();
  const rx = /\{\{\s*([^{}]+?)\s*\}\}/g;
  for (const src of [r.positive || '', r.negative || '']) {
    let m;
    while ((m = rx.exec(src))) {
      const name = m[1].trim();
      if (name && !seen.has(name)) { seen.add(name); vars.push(name); }
    }
  }
  return vars;
}

function renderRecipeText(text, values) {
  return String(text || '').replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (full, name) => {
    const key = String(name).trim();
    const v = values[key];
    return v !== undefined && String(v).trim() !== '' ? String(v).trim() : full;
  });
}

function openRecipeVarsModal(r, vars) {
  openCustomModal(`填充配方变量 — ${r.title}`, (box) => {
    const inputs = {};
    for (const v of vars) {
      const inp = h('input', { type: 'text', value: '', placeholder: `{{${v}}} 填入内容` });
      inputs[v] = inp;
      box.appendChild(h('label', { class: 'form-field' },
        h('span', { class: 'form-label', text: `{{${v}}}` }), inp));
    }
    const preview = h('textarea', { class: 'comfy-input refine-textarea', rows: 5, readonly: true, style: 'margin-top:8px;' });
    const negPreview = h('textarea', { class: 'comfy-input refine-textarea', rows: 2, readonly: true, style: 'margin-top:6px;' });
    const update = () => {
      const vals = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value]));
      const pos = renderRecipeText(r.positive || '', vals);
      const neg = renderRecipeText(r.negative || '', vals);
      preview.value = pos;
      negPreview.value = neg;
      return { pos, neg, vals };
    };
    for (const inp of Object.values(inputs)) inp.addEventListener('input', update);
    box.appendChild(h('div', { class: 'form-label', text: '填充后的正向提示词' }));
    box.appendChild(preview);
    if (r.negative) { box.appendChild(h('div', { class: 'form-label', text: '填充后的负向提示词' })); box.appendChild(negPreview); }
    box.appendChild(h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;' },
      h('button', { class: 'button', text: '复制填充后的正向', on: { click: () => { const { pos } = update(); void copyText(pos, '正向提示词'); } } }),
      h('button', { class: 'button', text: '复制正+负', on: { click: () => { const { pos, neg } = update(); void copyText(neg ? `${pos}\n\nNegative prompt: ${neg}` : pos, '填充后的提示词'); } } }),
      h('button', {
        class: 'button button-primary', text: '用填充结果复刻出图',
        on: { click: () => {
          const { pos, neg } = update();
          const overridden = { ...r, positive: pos, negative: neg, params_json: JSON.stringify({ ...parseParams(r), raw_prompt: undefined }) };
          const modal = document.getElementById('shortcutsModal'); if (modal) modal.hidden = true;
          if (uiHooks.openComfyDialog) void uiHooks.openComfyDialog({ recipe: overridden });
          else void copyText(pos, '正向提示词');
        } },
      })));
    update();
  }, '关闭', true, '把提示词里的 {{变量}} 替换成这次想用的内容；留空的变量保持原样。原配方不会被修改。');
}

function buildRecipeCard(r) {
  const params = parseParams(r);
  const loras = parseLoras(r);
  const card = h('div', { class: 'module-card' });
  const cover = r.cover_path || r.source_image;
  if (cover) {
    card.appendChild(h('img', {
      class: 'module-card-cover', src: thumbnailUrl({ fullpath: cover, date: '' }, 420), loading: 'lazy', alt: r.title,
      style: 'cursor:zoom-in;', title: '点击放大预览配方参考图',
      on: { click: () => openCoverPreview(r) },
    }));
  } else {
    card.appendChild(h('div', { class: 'module-card-cover', style: 'display:flex;align-items:center;justify-content:center;color:var(--muted);', text: '文字配方（无参考图）' }));
  }

  const body = h('div', { class: 'module-card-body' });
  const badges = h('div', { style: 'display:flex;flex-wrap:wrap;gap:4px;' });
  if (r.favorite) badges.appendChild(h('span', { class: 'badge ok', text: '♥ 收藏' }));
  if (params.model) badges.appendChild(h('span', { class: 'badge', text: `模型 ${params.model}` }));
  if (params.steps != null) badges.appendChild(h('span', { class: 'badge', text: `Steps ${params.steps}` }));
  if (loras.length) badges.appendChild(h('span', { class: 'badge', text: `${loras.length} 个 LoRA` }));
  body.appendChild(badges);
  body.appendChild(h('div', { class: 'module-card-title', text: r.title }));

  const shortPos = (r.positive || '').slice(0, 130) + ((r.positive || '').length > 130 ? '…' : '');
  body.appendChild(h('div', { class: 'module-card-meta', text: shortPos || '（未填写正向提示词）' }));
  if (loras.length) {
    const loraText = loras.map((l) => `${l.name}${l.weight !== undefined ? '@' + l.weight : ''}`).join('、');
    body.appendChild(h('div', { class: 'lora-formula', text: loraText.slice(0, 120) }));
  }

  const actions = h('div', { class: 'module-card-actions' });
  actions.appendChild(h('button', { class: 'button', text: '复制提示词', on: { click: () => void copyText(r.positive || '', '正向提示词') } }));
  const vars = extractRecipeVars(r);
  if (vars.length) {
    actions.appendChild(h('button', { class: 'button', text: `填充变量（${vars.length}）`, title: `配方里含 {{变量}} 占位符：${vars.join('、')}`, on: { click: () => openRecipeVarsModal(r, vars) } }));
  }
  actions.appendChild(h('button', { class: 'button', text: '复制 JSON', title: '复制这条配方的 JSON，可粘贴保存后通过「导入 JSON」导入', on: { click: () => void copyText(JSON.stringify({ recipes: [r] }, null, 2), '配方 JSON') } }));
  actions.appendChild(h('button', { class: 'button', text: '编辑', on: { click: () => void editRecipeFlow(r) } }));
  actions.appendChild(h('button', {
    class: 'button button-primary', text: '复刻出图', title: '带入预检面板，确认后发送到 ComfyUI',
    on: { click: () => { if (uiHooks.openComfyDialog) void uiHooks.openComfyDialog({ recipe: r }); else void copyText(r.positive, '提示词'); } },
  }));
  actions.appendChild(h('button', {
    class: 'button', text: r.favorite ? '取消收藏' : '收藏',
    on: {
      click: async () => {
        try { await updateRecipe({ ...r, favorite: !r.favorite }); await loadRecipesView(); } catch (e) { showToast(e.message); }
      },
    },
  }));
  actions.appendChild(h('button', {
    class: 'button button-danger', text: '删除',
    on: {
      click: async () => {
        if (!await askConfirm(`删除配方「${r.title}」？（只删除配方记录，不影响原图）`, '删除配方', '删除')) return;
        try { await deleteRecipe(r.id); showToast('配方已删除'); await loadRecipesView(); } catch (e) { showToast(e.message); }
      },
    },
  }));
  body.appendChild(actions);
  card.appendChild(body);
  return card;
}

function openCoverPreview(r) {
  const src = r.cover_path || r.source_image;
  if (!src) return;
  openCustomModal(`参考图预览 — ${r.title}`, (box) => {
    box.appendChild(h('img', { src: thumbnailUrl({ fullpath: src, date: '' }, 1024), style: 'max-width:100%;max-height:60vh;object-fit:contain;display:block;margin:0 auto 10px;border-radius:8px;' }));
    const info = h('div', { class: 'module-card-meta', text: `来源文件：${r.source_image || '—'}` });
    box.appendChild(info);
    const acts = h('div', { style: 'display:flex;gap:8px;margin-top:10px;' },
      h('button', { class: 'button', text: '复制工作流 JSON', on: { click: async () => { const p = parseParams(r); if (p.raw_prompt) void copyText(p.raw_prompt, '完整工作流 JSON'); else showToast('该配方没有保存原始工作流 JSON'); } } }));
    box.appendChild(acts);
  });
}

export async function editRecipeFlow(r) {
  const isNew = !r;
  const p = r ? parseParams(r) : {};
  const title = r ? r.title : '未命名配方';
  const vals = await showFormModal({
    title: isNew ? '新建配方' : `编辑配方：${r.title}`,
    tip: '提示词支持逗号分隔的英文标签或中文描述，也可以写 {{主题}}、{{风格}} 这类变量占位符，出图前在「填充变量」里替换；保存后参数快照用于复刻出图或手工粘贴。',
    fields: [
      { name: 'title', label: '配方名称', value: title },
      { name: 'positive', label: '正向提示词', type: 'textarea', rows: 4, value: r ? r.positive : '' },
      { name: 'negative', label: '负向提示词', type: 'textarea', rows: 2, value: r ? r.negative : '' },
      { name: 'steps', label: 'Steps', type: 'number', value: p.steps ?? 8 },
      { name: 'cfg', label: 'CFG', type: 'number', value: p.cfg ?? 1 },
      { name: 'seed', label: 'Seed（固定种子）', value: p.seed ?? -1 },
      { name: 'sampler', label: '采样器（如 euler）', value: p.sampler || 'euler' },
      { name: 'scheduler', label: '调度器（如 simple / normal）', value: p.scheduler || 'simple' },
      { name: 'model', label: '主模型名（参考展示用，出图预检时核对）', value: p.model || '' },
      { name: 'note', label: '备注', type: 'textarea', rows: 2, value: r ? r.note : '' },
      { name: 'favorite', label: '收藏配方', type: 'select', value: r?.favorite ? '1' : '0', options: [{ value: '0', label: '普通' }, { value: '1', label: '♥ 收藏' }] },
    ],
    validate: (v) => (v.title.trim() ? '' : '配方名称不能为空'),
  });
  if (!vals) return;

  const params = {
    ...(r ? p : {}),
    steps: Number(vals.steps) || 8, cfg: Number(vals.cfg), sampler: vals.sampler.trim(),
    scheduler: vals.scheduler.trim(), model: vals.model.trim(),
  };
  const seedStr = String(vals.seed).trim();
  if (/^\d+$/.test(seedStr)) params.seed = Number(seedStr);

  try {
    if (isNew) {
      await createRecipe({
        title: vals.title.trim(), positive: vals.positive, negative: vals.negative,
        params, loras: r ? parseLoras(r) : [], favorite: vals.favorite === '1', note: vals.note,
      });
    } else {
      await updateRecipe({
        id: r.id, title: vals.title.trim(), positive: vals.positive, negative: vals.negative,
        params, loras: parseLoras(r), favorite: vals.favorite === '1', note: vals.note,
      });
    }
    showToast('配方已保存');
    await loadRecipesView();
  } catch (e) { showToast('保存失败：' + e.message); }
}

function triggerImportFile() {
  const input = h('input', { type: 'file', accept: '.json,application/json', style: 'display:none;' });
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const res = await importRecipesJson(text);
      showToast(`导入完成：成功 ${res.imported} 条${res.skipped ? `，跳过无效项 ${res.skipped} 条` : ''}`);
      await loadRecipesView();
    } catch (e) { showToast('导入失败：' + e.message); }
  });
  document.body.appendChild(input);
  input.click();
  setTimeout(() => input.remove(), 60000);
}

async function exportAllFlow() {
  try {
    const res = await exportRecipesToFolder('');
    showToast(`已导出 ${res.count} 个配方到文件`);
    openCustomModal('配方导出成功', (box) => {
      box.appendChild(h('p', { text: `共导出 ${res.count} 个配方（JSON 格式），保存路径：` }));
      box.appendChild(h('div', { class: 'lora-formula', text: res.path, style: 'margin:10px 0;' }));
      box.appendChild(h('button', { class: 'button', text: '打开所在文件夹', on: { click: () => openImageFolder(res.path) } }));
    });
  } catch (e) { showToast('导出失败：' + e.message); }
}

// ---- 提示词片段拼接器 ----
async function renderSnippetsTab(host, stickyHost) {
  clear(host);
  const composer = h('textarea', {
    rows: 4, class: 'inspector-comment', placeholder: '拼接区：点击下方片段的「＋插入」会把片段追加到这里，可用逗号或换行分隔。', style: 'font-size:14px;',
  });
  composer.value = composerText;
  composer.addEventListener('input', () => { composerText = composer.value; });

  const saveComposerBtn = h('button', {
    class: 'button button-primary', text: '把拼接结果存为配方',
    on: {
      click: async () => {
        if (!composer.value.trim()) { showToast('拼接区还是空的，先点几个片段插入'); return; }
        const vals = await showFormModal({
          title: '将拼接提示词保存为配方',
          fields: [{ name: 'title', label: '配方名称', value: '拼接配方' }],
          validate: (v) => (v.title.trim() ? '' : '名称不能为空'),
        });
        if (!vals) return;
        try {
          await createRecipe({ title: vals.title.trim(), positive: composer.value.trim(), negative: '', params: {}, loras: [], favorite: false, note: '' });
          showToast('已保存到配方库（切回配方库标签即可查看）');
        } catch (e) { showToast('保存失败：' + e.message); }
      },
    },
  });

  const compActions = h('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 14px;' },
    h('button', { class: 'button', text: '复制拼接结果', on: { click: () => void copyText(composer.value, '拼接提示词') } }),
    h('button', { class: 'button', text: '清空拼接区', on: { click: () => { composerText = ''; composer.value = ''; } } }),
    saveComposerBtn,
    h('button', { class: 'button', text: '＋新建片段', on: { click: () => void addSnippetFlow() } }));

  const tabsHost = h('div', { class: 'snippet-cat-tabs' });
  const listHost = h('div');
  host.appendChild(h('div', { class: 'asset-inspector', style: 'padding:12px;' },
    h('div', { class: 'inspector-label', text: '提示词组合器（片段自由拼接）', style: 'margin-bottom:6px;display:block;' }), composer, compActions));
  stickyHost.appendChild(tabsHost);
  host.appendChild(listHost);

  const data = await getSnippets('');
  snippetsCache = data.snippets || [];
  const cats = ['', ...(data.categories || [])];
  clear(tabsHost);
  for (const c of cats) {
    tabsHost.appendChild(h('button', {
      class: 'mini-chip', 'aria-pressed': String(snippetCat === c),
      text: c || '全部片段',
      on: { click: () => { snippetCat = c; renderSnippetList(listHost); void highlightCatTabs(tabsHost); } },
    }));
  }
  renderSnippetList(listHost);

  function renderSnippetList(container) {
    clear(container);
    const list = snippetsCache.filter((s) => !snippetCat || s.category === snippetCat);
    if (!list.length) { container.appendChild(h('div', { class: 'empty-panel', text: '该分类下还没有片段' })); return; }
    const grid = h('div', { class: 'module-grid' });
    for (const s of list) {
      grid.appendChild(h('div', { class: 'module-card' }, h('div', { class: 'module-card-body' },
        h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;' },
          h('span', { class: 'module-card-title', text: s.title }),
          h('span', { class: 'badge', text: s.category })),
        h('div', { class: 'lora-formula', text: s.content }),
        h('div', { class: 'module-card-actions' },
          h('button', {
            class: 'button', text: '＋插入到拼接区',
            on: { click: () => { const cur = composer.value.trim(); composer.value = cur ? `${cur}, ${s.content}` : s.content; composerText = composer.value; } },
          }),
          h('button', {
            class: 'button', text: '复制',
            on: { click: () => void copyText(s.content, '片段') },
          }),
          h('button', {
            class: 'button', text: '删除',
            on: {
              click: async () => {
                try { await deleteSnippet(s.id); snippetsCache = snippetsCache.filter((x) => x.id !== s.id); renderSnippetList(container); } catch (e) { showToast(e.message); }
              },
            },
          })))));
    }
    container.appendChild(grid);
  }

  function highlightCatTabs(tabsEl) {
    for (const b of tabsEl.children) b.setAttribute('aria-pressed', String(b.textContent === (snippetCat || '全部片段')));
  }
}

async function addSnippetFlow() {
  const vals = await showFormModal({
    title: '新建提示词片段',
    fields: [
      { name: 'category', label: '分类（如：画风 / 光影 / 人物 / 我的标签）', value: snippetCat || '自定义' },
      { name: 'title', label: '片段名称', value: '', placeholder: '例如：胶片颗粒感' },
      { name: 'content', label: '提示词内容', type: 'textarea', rows: 3, value: '', placeholder: 'film grain, analog photography' },
    ],
    validate: (v) => (v.category.trim() && v.title.trim() && v.content.trim() ? '' : '分类、名称和内容都不能为空'),
  });
  if (!vals) return;
  try {
    await addSnippet(vals.category.trim(), vals.title.trim(), vals.content.trim());
    showToast('片段已添加');
    snippetCat = vals.category.trim();
    await loadRecipesView();
  } catch (e) { showToast('添加失败：' + e.message); }
}

/** 灯箱「存为配方」入口 */
export async function saveCurrentImageAsRecipe(file) {
  if (!file) return;
  const defaultTitle = file.name.replace(/\.[^.]+$/, '');
  const vals = await showFormModal({
    title: '存为配方',
    extraNote: '会把这张图的正/负提示词、生成参数、LoRA 权重和原始工作流 JSON 一起快照保存，原图不受任何影响。',
    fields: [
      { name: 'title', label: '配方名称', value: defaultTitle },
      { name: 'note', label: '配方备注（可选）', type: 'textarea', rows: 2, value: '' },
    ],
    validate: (v) => (v.title.trim() ? '' : '配方名称不能为空'),
  });
  if (!vals) return;
  try {
    await createRecipeFromImage(file.fullpath, vals.title.trim());
    showToast('已保存到配方库（左侧「配方与提示词」查看）');
  } catch (e) { showToast('保存配方失败：' + e.message); }
}
