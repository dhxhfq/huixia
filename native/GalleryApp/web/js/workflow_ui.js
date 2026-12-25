import { getWorkflowDetail, exportWorkflowJson, exportCleanImages, getExportDefaults, openImageFolder } from './api.js';
import { h, clear } from './dom.js';
import { elements, hideLightbox, showToast } from './view.js';
import { showFormModal, openCustomModal } from './modal.js';
import { copyText } from './lightbox.js';
import { state, uiHooks } from './state.js';

let exportDefaultsCache = null;
let hooksRef = null;

export function initWorkflowUiModule(hooks) {
  hooksRef = hooks || {};
  uiHooks.copyWorkflowJson = (file) => copyWorkflowFlow(file);
  uiHooks.exportCleanFiles = (paths) => cleanExportFlow(paths);

  elements.copyWorkflowBtn?.addEventListener('click', () => {
    const f = state.files[state.activeIndex];
    if (f) void copyWorkflowFlow(f);
  });
  elements.exportWorkflowBtn?.addEventListener('click', () => {
    const f = state.files[state.activeIndex];
    if (f) void exportWorkflowFlow(f);
  });
  elements.viewWorkflowNodesBtn?.addEventListener('click', () => {
    const f = state.files[state.activeIndex];
    if (f) void showNodesFlow(f);
  });
  elements.cleanExportBtn?.addEventListener('click', () => {
    const f = state.files[state.activeIndex];
    if (f) void cleanExportFlow([f.fullpath]);
  });
  elements.batchExportBtn?.addEventListener('click', () => {
    const paths = state.files.filter((f) => state.selectedPaths.has(f.fullpath)).map((f) => f.fullpath);
    if (!paths.length) { showToast('请先勾选要导出的图片'); return; }
    void cleanExportFlow(paths);
  });
  elements.findSimilarClusterBtn?.addEventListener('click', () => {
    const f = state.files[state.activeIndex];
    if (!f) return;
    const hash = f.arch_hash || '';
    if (!hash) { showToast('该图片暂时没有管线哈希（可先点击「同步新图」补全元数据）'); return; }
    findSamePipeline(hash, hooks?.switchView);
  });
}

async function copyWorkflowFlow(file) {
  try {
    const detail = await getWorkflowDetail(file.fullpath);
    if (detail.prompt_json && detail.has_prompt) {
      await copyText(detail.prompt_json, 'ComfyUI 工作流 JSON（可粘贴进 ComfyUI 加载）');
    } else {
      showToast('这张图里没有 ComfyUI 工作流（prompt）元数据');
    }
    return detail.has_prompt;
  } catch (e) {
    showToast('读取工作流失败：' + e.message);
    return false;
  }
}

async function exportWorkflowFlow(file) {
  try {
    if (!exportDefaultsCache) exportDefaultsCache = await getExportDefaults();
    const base = file.name.replace(/\.[^.]+$/, '') + '_workflow';
    const vals = await showFormModal({
      title: '导出 ComfyUI 工作流 .json',
      okLabel: '导出 JSON',
      extraNote: '导出可直接拖进 ComfyUI 加载的工作流文件。只写到指定文件夹的新文件，绝不改动原图。',
      fields: [
        { name: 'filename', label: '文件名（自动加 .json，重名自动编号）', value: base },
        { name: 'dir', label: '保存到文件夹（完整路径）', value: exportDefaultsCache.workflow_dir },
      ],
      validate: (v) => (v.dir.trim() && v.filename.trim() ? '' : '文件名和保存目录都不能为空'),
    });
    if (!vals) return false;
    const res = await exportWorkflowJson({ path: file.fullpath, filename: vals.filename.trim(), dir: vals.dir.trim() });
    showSavedModal('工作流已导出', res.file_path, res.dir, '把该 .json 拖入 ComfyUI 窗口即可还原整套节点。');
    return true;
  } catch (e) {
    showToast('导出工作流失败：' + e.message);
    return false;
  }
}

async function showNodesFlow(file) {
  try {
    const detail = await getWorkflowDetail(file.fullpath);
    openCustomModal(`工作流节点详情 — ${file.name}`, (body) => {
      body.appendChild(h('p', { class: 'modal-note', text: `共 ${(detail.nodes || []).length} 个节点；${detail.has_prompt ? '含可执行工作流（prompt）' : '未找到可执行 prompt 工作流'}` }));
      const wrap = h('div', { class: 'diff-table-wrap', style: 'max-height:56vh;' });
      const thead = h('thead', null, h('tr', null,
        h('th', { text: '节点 ID' }), h('th', { text: '节点类型' }), h('th', { text: '关键输入' })));
      const tbody = h('tbody', null, (detail.nodes || []).map((n) => h('tr', null,
        h('td', { text: String(n.id) }),
        h('td', { text: n.classType }),
        h('td', { text: n.summary || '—' }))));
      wrap.appendChild(h('table', { class: 'diff-table' }, thead, tbody));
      body.appendChild(wrap);
      if (detail.prompt_json) {
        body.appendChild(h('details', { style: 'margin-top:8px;' },
          h('summary', { style: 'cursor:pointer;font-size:14px;', text: '查看原始工作流 JSON 文本' }),
          h('pre', { class: 'workflow-pre', text: detail.prompt_json })));
      }
    });
  } catch (e) {
    showToast('读取节点详情失败：' + e.message);
  }
}

async function cleanExportFlow(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) { showToast('没有可导出的图片'); return false; }
  if (list.length > 1000) { showToast(`单次干净导出最多 1000 张，当前选了 ${list.length} 张，请分批操作`); return false; }
  try {
    if (!exportDefaultsCache) exportDefaultsCache = await getExportDefaults();
    const vals = await showFormModal({
      title: `干净导出副本（已选 ${list.length} 张）`,
      okLabel: '开始导出副本',
      extraNote: '只去掉 PNG 里的提示词、工作流、EXIF 文本块，像素与原图 100% 一致；原图原地不动，导出到独立文件夹。',
      fields: [{ name: 'dir', label: '导出到文件夹（完整路径）', value: exportDefaultsCache.clean_dir }],
      validate: (v) => (v.dir.trim() ? '' : '导出目录不能为空'),
    });
    if (!vals) return false;
    const res = await exportCleanImages(list, vals.dir.trim());
    const okLines = (res.files || []).map((x) => x.output);
    const failLines = (res.failed || []).map((x) => `失败：${x.path}（${x.reason}）`);
    showSavedModal(
      `干净导出完成：成功 ${res.exported} 张${res.failed?.length ? `，失败 ${res.failed.length} 张` : ''}（原图未动）`,
      [...okLines, ...failLines].join('\n') || '未生成文件',
      res.dir,
      '导出的新副本已剥离提示词/工作流/EXIF，可直接发给别人而不泄露生成参数。',
    );
    return res.exported > 0;
  } catch (e) {
    showToast('干净导出失败：' + e.message);
    return false;
  }
}

function showSavedModal(title, pathText, dir, note) {
  openCustomModal(title, (body) => {
    body.appendChild(h('p', { class: 'modal-note', text: note }));
    body.appendChild(h('div', { class: 'workflow-pre', style: 'max-height:30vh;', text: pathText }));
    body.appendChild(h('div', { style: 'margin-top:10px;display:flex;gap:8px;' },
      h('button', { class: 'button button-primary', text: '打开导出文件夹', on: { click: () => void openImageFolder(dir).catch((e) => showToast(e.message)) } })));
  });
}

function findSamePipeline(hash, switchView) {
  hideLightbox();
  state.archHashFilter = hash;
  state.promptHashFilter = '';
  state.groupBy = '';
  state.folder = '';
  state.collectionId = null;
  state.collectionName = '';
  state.groupByLora = false;
  if (elements.groupBySelect) elements.groupBySelect.value = '';
  if (state.view !== 'album') {
    switchView('album', { keepFilters: true });
  } else {
    void loadImagesDirect();
  }
  showToast(`已筛选同管线图片（#${hash}）`);
}

async function loadImagesDirect() {
  if (hooksRef?.loadImages) await hooksRef.loadImages();
  window.scrollTo(0, 0);
}
