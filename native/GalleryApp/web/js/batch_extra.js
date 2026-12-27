import { batchFavorites, batchUserTags, getCollections, modifyCollectionItems, saveAssetMeta } from './api.js';
import { state } from './state.js';
import { showToast, STATUS_META, statusLabel } from './view.js';
import { showFormModal } from './modal.js';

function selectedPaths() {
  return state.files.filter((f) => state.selectedPaths.has(f.fullpath)).map((f) => f.fullpath);
}

async function runBatch(fn, label) {
  const paths = selectedPaths();
  if (!paths.length) { showToast('请先勾选图片'); return false; }
  try {
    await fn(paths);
    showToast(`${label}完成（${paths.length} 张）`);
    return true;
  } catch (e) {
    showToast(`${label}失败：${e.message}`);
    return false;
  }
}

export function initBatchExtra(hooks) {
  const { loadImages, exitBatch, refreshSidebar } = hooks;

  document.getElementById('batchFavAddBtn')?.addEventListener('click', async () => {
    if (await runBatch((p) => batchFavorites(p, 'add'), '加入收藏')) { exitBatch(); void loadImages(); }
  });
  document.getElementById('batchFavRemoveBtn')?.addEventListener('click', async () => {
    if (await runBatch((p) => batchFavorites(p, 'remove'), '取消收藏')) { exitBatch(); void loadImages(); }
  });

  document.getElementById('batchStatusBtn')?.addEventListener('click', async () => {
    const options = STATUS_META.map((s) => ({ value: s.id, label: s.id ? `${s.label}（${s.action}）` : s.label }));
    const vals = await showFormModal({
      title: `批量设置状态（已选 ${selectedPaths().length} 张）`,
      fields: [{ name: 'status', label: '工作流状态', type: 'select', value: 1, options }],
    });
    if (!vals) return;
    const status = Number(vals.status);
    if (await runBatch((p) => saveAssetMeta({ paths: p, status }), `设为「${statusLabel(status)}」`)) { exitBatch(); void loadImages(); }
  });

  document.getElementById('batchTagBtn')?.addEventListener('click', async () => {
    const vals = await showFormModal({
      title: `批量添加/移除自定义标签（已选 ${selectedPaths().length} 张）`,
      fields: [
        { name: 'tag', label: '标签名（如：古风备选）', value: '', placeholder: '输入标签名' },
        { name: 'op', label: '操作', type: 'select', value: 'add', options: [{ value: 'add', label: '添加标签' }, { value: 'remove', label: '移除标签' }] },
      ],
      validate: (v) => (v.tag.trim() ? '' : '标签名不能为空'),
    });
    if (!vals) return;
    if (await runBatch((p) => batchUserTags(p, vals.tag.trim(), vals.op), '自定义标签更新')) {
      exitBatch(); void loadImages(); refreshSidebar?.();
    }
  });

  document.getElementById('batchCollectionBtn')?.addEventListener('click', async () => {
    const data = await getCollections();
    const cols = data.collections || [];
    if (!cols.length) { showToast('请先在左侧「＋新建」创建一个虚拟相册'); return; }
    const vals = await showFormModal({
      title: `加入/移出虚拟相册（已选 ${selectedPaths().length} 张）`,
      extraNote: '只修改数据库归集关系，不会移动或复制磁盘上的图片文件。',
      fields: [
        { name: 'cid', label: '选择虚拟相册', type: 'select', value: cols[0].id, options: cols.map((c) => ({ value: c.id, label: `${c.name}（当前 ${c.count} 张）` })) },
        { name: 'op', label: '操作', type: 'select', value: 'add', options: [{ value: 'add', label: '加入相册' }, { value: 'remove', label: '从该相册移出' }] },
      ],
    });
    if (!vals) return;
    const cid = Number(vals.cid);
    if (await runBatch((p) => modifyCollectionItems(cid, p, vals.op), '虚拟相册归集更新')) {
      exitBatch(); refreshSidebar?.(); if (state.collectionId === cid) void loadImages();
    }
  });
}
