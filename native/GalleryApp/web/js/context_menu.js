import { batchFavorites, openImageFolder, saveAssetMeta } from './api.js';
import { state, uiHooks } from './state.js';
import { STATUS_META, elements, setBatchSelection, showToast, statusLabel, updateSelection } from './view.js';
import { batchMoveToRecycle, batchPurge, batchRestore, enterBatchModePreserve, exitBatchMode } from './batch.js';
import { h } from './dom.js';

let hooks = { openImage: async () => {}, loadImages: async () => {} };
let menuEl = null;

function closeMenu() {
  if (!menuEl) return;
  menuEl.remove();
  menuEl = null;
}

function addItem(parent, item) {
  if (!item) return;
  if (item.separator) {
    parent.appendChild(h('div', { class: 'ctx-sep', role: 'separator' }));
    return;
  }
  if (item.header) {
    parent.appendChild(h('div', { class: 'ctx-header', text: item.header, title: item.title || item.header }));
    return;
  }
  if (item.submenu) {
    const wrap = h('div', { class: 'ctx-item ctx-has-sub', role: 'menuitem', tabindex: '0', 'aria-haspopup': 'true' },
      h('span', { class: 'ctx-label', text: item.label }),
      h('span', { class: 'ctx-arrow', text: '▸' }));
    const sub = h('div', { class: 'ctx-submenu', role: 'menu' });
    for (const subItem of item.submenu) addItem(sub, subItem);
    wrap.appendChild(sub);
    wrap.addEventListener('click', (ev) => {
      if (ev.target.closest('.ctx-submenu')) return;
      ev.stopPropagation();
      wrap.classList.toggle('open');
    });
    wrap.addEventListener('mouseenter', () => wrap.classList.add('open'));
    wrap.addEventListener('mouseleave', () => wrap.classList.remove('open'));
    wrap.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'ArrowRight') {
        ev.preventDefault();
        wrap.classList.add('open');
        sub.querySelector('button.ctx-item')?.focus();
      }
    });
    parent.appendChild(wrap);
    return;
  }
  const btn = h('button', {
    type: 'button',
    class: `ctx-item${item.danger ? ' danger' : ''}`,
    role: 'menuitem',
    disabled: Boolean(item.disabled),
  }, h('span', { class: 'ctx-label', text: item.label }), item.hint ? h('span', { class: 'ctx-hint', text: item.hint }) : null);
  btn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (btn.disabled) return;
    closeMenu();
    try { await item.action?.(); } catch (error) { showToast(`操作失败：${error?.message || error}`); }
  });
  parent.appendChild(btn);
}

function selectedTargets(file) {
  if (state.batchMode) {
    if (!state.selectedPaths.has(file.fullpath)) {
      state.selectedPaths.clear();
      state.selectedPaths.add(file.fullpath);
      updateSelection(state.selectedPaths);
      setBatchSelection(state.selectedPaths.size, state.files.length);
    }
    return state.files.filter((item) => state.selectedPaths.has(item.fullpath));
  }
  if (state.selectedPaths.has(file.fullpath) && state.selectedPaths.size > 1) {
    return state.files.filter((item) => state.selectedPaths.has(item.fullpath));
  }
  return [file];
}

async function applyFavorite(targets, add) {
  const paths = targets.map((item) => item.fullpath);
  await batchFavorites(paths, add ? 'add' : 'remove');
  for (const item of targets) item.favorite = add ? 1 : 0;
  showToast(`${add ? '已加入收藏' : '已取消收藏'}（${paths.length} 张）`);
  if (paths.length > 1 && state.batchMode) exitBatchMode();
  await hooks.loadImages();
}

async function applyStatus(targets, status) {
  const paths = targets.map((item) => item.fullpath);
  await saveAssetMeta({ paths, status });
  for (const item of targets) item.status = status;
  showToast(`已标记为「${statusLabel(status)}」（${paths.length} 张）`);
  if (paths.length > 1 && state.batchMode) exitBatchMode();
  await hooks.loadImages();
}

async function openFolder(file) {
  try { await openImageFolder(file.fullpath); } catch (error) { showToast(`打开文件夹失败：${error.message}`); }
}

// 标签、相册、导出等批量能力仍由批量操作条统一实现；右键只负责同步选择并触发对应入口，避免复制业务逻辑。
function runBatchCommand(buttonId, targets) {
  const btn = document.getElementById(buttonId);
  if (!btn) { showToast('当前版本未提供该操作入口'); return; }
  state.selectedPaths = new Set(targets.map((item) => item.fullpath));
  if (!state.batchMode) enterBatchModePreserve();
  else {
    updateSelection(state.selectedPaths);
    setBatchSelection(state.selectedPaths.size, state.files.length);
  }
  btn.click();
}

function buildItems(file, index, targets) {
  const multi = targets.length > 1;
  const inRecycle = state.mode === 'recycle';
  const items = [{ header: multi ? `已选 ${targets.length} 张图片` : file.name, title: file.name }];
  if (!inRecycle) {
    if (!multi) {
      items.push({ label: '打开', action: () => hooks.openImage(index) });
      items.push({ label: '打开所在文件夹', action: () => openFolder(file) });
      items.push({ label: 'ComfyUI 细化…', action: () => { if (uiHooks.openRefineDialog) uiHooks.openRefineDialog({ path: file.fullpath }); } });
      items.push({ separator: true });
    }
    const allFavorite = targets.every((item) => item.favorite);
    items.push({
      label: allFavorite ? `取消收藏${multi ? `（${targets.length} 张）` : ''}` : `加入收藏${multi ? `（${targets.length} 张）` : ''}`,
      action: () => applyFavorite(targets, !allFavorite),
    });
    items.push({
      label: `设为状态${multi ? `（${targets.length} 张）` : ''}`,
      submenu: STATUS_META.map((status) => ({
        label: `${!multi && Number(file.status) === status.id ? '✓ ' : ''}${status.label}`,
        hint: status.action,
        action: () => applyStatus(targets, status.id),
      })),
    });

    if (multi) {
      items.push({ separator: true });
      items.push({ label: '加标签…', action: () => runBatchCommand('batchTagBtn', targets) });
      items.push({ label: '加入相册…', action: () => runBatchCommand('batchCollectionBtn', targets) });
      if (targets.length === 2) {
        items.push({ label: '对比这两张', action: () => runBatchCommand('batchCompareBtn', targets) });
      }
      items.push({ label: '干净导出…', action: () => runBatchCommand('batchExportBtn', targets) });
      items.push({
        label: '批量细化…',
        disabled: targets.length > 50,
        hint: targets.length > 50 ? '单次最多 50 张' : '',
        action: () => runBatchCommand('batchRefineBtn', targets),
      });
    } else {
      items.push({
        label: '选中此图（进入多选）',
        action: () => {
          state.selectedPaths.clear();
          state.selectedPaths.add(file.fullpath);
          enterBatchModePreserve();
        },
      });
    }
    items.push({ separator: true });
    items.push({
      label: multi ? `移到回收站（${targets.length} 张）` : '移到回收站',
      danger: true,
      action: () => batchMoveToRecycle(targets),
    });
    return items;
  }
  if (!multi) {
    items.push({ label: '打开', action: () => hooks.openImage(index) });
    items.push({ label: '打开所在回收站目录', action: () => openFolder(file) });
    items.push({ separator: true });
  }
  items.push({ label: multi ? `恢复选中（${targets.length} 张）` : '恢复原位置', action: () => batchRestore(targets) });
  items.push({ label: multi ? `永久删除（${targets.length} 张）` : '永久删除', danger: true, action: () => batchPurge(targets) });
  return items;
}

export function showContextMenu(clientX, clientY, items, ariaLabel = '操作菜单') {
  closeMenu();
  const menu = h('div', { class: 'ctx-menu', role: 'menu', 'aria-label': ariaLabel });
  for (const item of items) addItem(menu, item);
  document.body.appendChild(menu);
  menuEl = menu;
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8));
  const top = Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  if (left + rect.width + 190 > window.innerWidth) menu.classList.add('ctx-submenu-left');
  menu.querySelector('button.ctx-item:not([disabled])')?.focus({ preventScroll: true });
}

function openMenuFor(index, clientX, clientY) {
  const file = state.files[index];
  if (!file) return;
  const targets = selectedTargets(file);
  if (!targets.length) return;
  showContextMenu(clientX, clientY, buildItems(file, index, targets), '图片操作菜单');
}

function onContextMenu(ev) {
  const row = ev.target?.closest?.('[data-fullpath]');
  if (!row) return;
  const container = row.closest('#grid, #listWrap');
  if (!container) return;
  const index = state.files.findIndex((file) => file.fullpath === row.dataset.fullpath);
  if (index < 0) return;
  ev.preventDefault();
  ev.stopPropagation();
  openMenuFor(index, ev.clientX, ev.clientY);
}

function visibleMenuButtons() {
  if (!menuEl) return [];
  return [...menuEl.querySelectorAll('button.ctx-item:not([disabled])')].filter((btn) => btn.getClientRects().length > 0);
}

export function initContextMenu(nextHooks) {
  hooks = { ...hooks, ...nextHooks };
  elements.grid?.addEventListener('contextmenu', onContextMenu);
  elements.listWrap?.addEventListener('contextmenu', onContextMenu);
  document.addEventListener('pointerdown', (ev) => {
    if (menuEl && !menuEl.contains(ev.target)) closeMenu();
  }, true);
  document.addEventListener('keydown', (ev) => {
    if (!menuEl) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu();
      return;
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      const buttons = visibleMenuButtons();
      if (!buttons.length) return;
      ev.preventDefault();
      const current = buttons.indexOf(document.activeElement);
      const next = ev.key === 'ArrowDown'
        ? (current + 1 + buttons.length) % buttons.length
        : (current - 1 + buttons.length) % buttons.length;
      buttons[next].focus();
    }
  }, true);
  window.addEventListener('resize', closeMenu);
  window.addEventListener('blur', closeMenu);
  elements.workspaceContent?.addEventListener('scroll', closeMenu, { passive: true });
}