import { getAssetDetail, modifyCollectionItems, batchUserTags, saveAssetMeta, getCollections } from './api.js';
import { currentFile } from './state.js';
import { h, clear } from './dom.js';
import { elements, showToast, STATUS_META, statusHint, statusLabel } from './view.js';

let currentPath = '';
let hooks = { onMetaChanged: () => {} };

export function initInspector(outerHooks) {
  hooks = { ...hooks, ...outerHooks };
}

export async function loadInspectorForFile(file) {
  const host = elements.assetInspectorHost;
  if (!host || !file) return;
  currentPath = file.fullpath;
  clear(host);
  host.appendChild(h('div', { class: 'asset-inspector', text: '正在读取资产管理信息…' }));
  try {
    const detail = await getAssetDetail(file.fullpath);
    if (currentFile()?.fullpath !== currentPath) return;
    renderInspectorBox(host, detail);
    // 同步卡片上的即时显示数据
    file.rating = detail.rating; file.status = detail.status; file.comment = detail.comment;
  } catch (e) {
    clear(host);
    host.appendChild(h('div', { class: 'asset-inspector', text: '资产信息读取失败：' + e.message }));
  }
}

function renderInspectorBox(host, detail) {
  clear(host);
  const box = h('div', { class: 'asset-inspector' });
  let rating = detail.rating || 0;
  let status = detail.status || 0;

  // 星级评分行
  const starRow = h('div', { class: 'inspector-row' }, h('span', { class: 'inspector-label', text: '评分' }));
  const starWrap = h('div', { class: 'star-rating' });
  const paintStars = () => {
    clear(starWrap);
    for (let i = 1; i <= 5; i++) {
      starWrap.appendChild(h('button', {
        type: 'button', class: `star-btn${i <= rating ? ' on' : ''}`, text: '★', title: `评为 ${i} 星`,
        on: { click: () => { rating = rating === i ? 0 : i; paintStars(); saveAssetMeta({ paths: [currentPath], rating }).then(() => hooks.onMetaChanged()).catch((e) => showToast('评分保存失败：' + e.message)); } },
      }));
    }
  };
  paintStars();
  starRow.appendChild(starWrap);
  starRow.appendChild(h('button', { class: 'side-mini-btn', text: '清除', on: { click: () => { rating = 0; paintStars(); saveAssetMeta({ paths: [currentPath], rating: 0 }).then(() => hooks.onMetaChanged()); } } }));
  box.appendChild(starRow);

  // 状态行
  const statusSel = h('select', { style: 'padding:4px 8px;border:1px solid var(--border);border-radius:5px;background:var(--bg);color:var(--text);' },
    STATUS_META.map((s) => h('option', { value: s.id, text: s.label, selected: s.id === status })));
  statusSel.value = String(status);
  const statusTip = h('span', { class: 'form-help', text: '快捷键 1–3 切换，0 清除' });
  box.appendChild(h('div', { class: 'inspector-row' }, h('span', { class: 'inspector-label', text: '状态' }), statusSel, statusTip));
  const statusHintLine = h('div', { class: 'form-help status-current-hint', style: 'margin:2px 0 4px;', text: status ? `处理方式：${statusHint(status)}` : '' });
  box.appendChild(statusHintLine);
  statusSel.addEventListener('change', async () => {
    const next = Number(statusSel.value);
    statusHintLine.textContent = next ? `处理方式：${statusHint(next)}` : '';
    try {
      await saveAssetMeta({ paths: [currentPath], status: next });
      showToast(`状态已设为「${statusLabel(next)}」${next ? `（${STATUS_META[next]?.action || ''}）` : ''}`);
      hooks.onMetaChanged();
    } catch (e) { showToast('状态保存失败：' + e.message); }
  });

  // 备注
  const commentInput = h('textarea', { class: 'inspector-comment', rows: 2, placeholder: '给这张图写个人备注（可被关键词搜索到）…', value: detail.comment || '' });
  const saveNoteBtn = h('button', {
    class: 'side-mini-btn', text: '保存备注',
    on: { click: async () => { try { await saveAssetMeta({ paths: [currentPath], comment: commentInput.value }); showToast('备注已保存'); hooks.onMetaChanged(); } catch (e) { showToast('备注失败：' + e.message); } } },
  });
  box.appendChild(h('div', { style: 'margin-top:6px;' }, h('div', { class: 'inspector-label', style: 'margin-bottom:4px;', text: '个人备注' }), commentInput, h('div', { style: 'text-align:right;margin-top:4px;' }, saveNoteBtn)));

  // 自定义标签
  const tagsHost = h('div', { style: 'display:flex;flex-wrap:wrap;gap:4px;align-items:center;' });
  const renderTags = () => {
    clear(tagsHost);
    for (const t of detail.user_tags || []) {
      tagsHost.appendChild(h('span', { class: 'tag-chip-inline' }, t, h('button', {
        text: '×', title: '移除该标签',
        on: { click: async () => { try { await batchUserTags([currentPath], t, 'remove'); detail.user_tags = detail.user_tags.filter((x) => x !== t); renderTags(); hooks.onMetaChanged(); } catch (e) { showToast(e.message); } } },
      })));
    }
    const inp = h('input', { type: 'text', placeholder: '加标签后回车', style: 'width:105px;font-size:12px;padding:3px 6px;border:1px solid var(--border);border-radius:4px;' });
    inp.addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const val = inp.value.trim();
      if (!val) return;
      try { await batchUserTags([currentPath], val, 'add'); detail.user_tags.push(val); renderTags(); hooks.onMetaChanged(); } catch (err) { showToast(err.message); }
    });
    tagsHost.appendChild(inp);
  };
  renderTags();
  box.appendChild(h('div', { class: 'inspector-row', style: 'margin-top:8px;' }, h('span', { class: 'inspector-label', text: '标签' }), tagsHost));

  // 所属虚拟相册
  const colsHost = h('div', { style: 'display:flex;flex-wrap:wrap;gap:4px;align-items:center;' });
  const renderCols = () => {
    clear(colsHost);
    for (const c of detail.collections || []) {
      colsHost.appendChild(h('span', { class: 'tag-chip-inline' }, c.name, h('button', {
        text: '×', title: '从该相册移出（不删图）',
        on: { click: async () => { try { await modifyCollectionItems(c.id, [currentPath], 'remove'); detail.collections = detail.collections.filter((x) => x.id !== c.id); renderCols(); } catch (e) { showToast(e.message); } } },
      })));
    }
    const addColBtn = h('button', {
      class: 'side-mini-btn', text: '＋入相册',
      on: {
        click: async () => {
          try {
            const data = await getCollections();
            const existingIds = new Set(detail.collections.map((x) => x.id));
            const available = (data.collections || []).filter((x) => !existingIds.has(x.id));
            if (!available.length) { showToast('已加入全部虚拟相册（或还没有其它相册）'); return; }
            const { showFormModal } = await import('./modal.js');
            const vals = await showFormModal({
              title: '加入虚拟相册',
              fields: [{ name: 'cid', label: '选择相册', type: 'select', value: available[0].id, options: available.map((c) => ({ value: c.id, label: c.name })) }],
            });
            if (!vals) return;
            const target = available.find((x) => x.id === Number(vals.cid));
            await modifyCollectionItems(Number(vals.cid), [currentPath], 'add');
            detail.collections.push({ id: target.id, name: target.name });
            renderCols();
          } catch (e) { showToast('操作失败：' + e.message); }
        },
      },
    });
    colsHost.appendChild(addColBtn);
  };
  renderCols();
  box.appendChild(h('div', { class: 'inspector-row' }, h('span', { class: 'inspector-label', text: '相册' }), colsHost));

  host.appendChild(box);
}
