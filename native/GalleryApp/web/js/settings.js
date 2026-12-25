import { getScanDirs, getVersion, savePrefs, setBoundDir } from './api.js';
import { state } from './state.js';
import { h, clear } from './dom.js';
import { askConfirm, showToast } from './view.js';
import { openCustomModal } from './modal.js';

let hooks = { afterBoundDirsChange: async () => {} };

export function initSettings(outerHooks) {
  hooks = { ...hooks, ...outerHooks };
}

export async function openSettingsDialog() {
  let currentDirs = await getScanDirs();

  openCustomModal('系统设置 — 扫描目录、ComfyUI 与外观偏好', (box) => {
    box.appendChild(h('h4', { text: '已绑定扫描目录', style: 'margin:6px 0 8px;' }));
    box.appendChild(h('p', { class: 'modal-note', text: '添加目录会立即扫描 PNG 入库；移除只取消扫描绑定，绝不删除硬盘原文件，评分与备注也会保留（重新绑定后恢复）。回收站目录不可绑定。' }));
    const listHost = h('div');
    box.appendChild(listHost);

    const renderDirs = () => {
      clear(listHost);
      for (const d of currentDirs) {
        listHost.appendChild(h('div', { class: 'snippet-item' },
          h('span', { text: d, style: 'word-break:break-all;' }),
          h('button', {
            text: '移除',
            on: {
              click: async () => {
                if (!await askConfirm(`取消绑定目录：\n${d}\n\n图片仅从当前索引隐藏（硬盘原图不删），确定移除吗？`, '移除扫描目录', '移除')) return;
                try {
                  const r = await setBoundDir(d, 'remove');
                  currentDirs = r.bound_dirs;
                  state.boundDirs = currentDirs;
                  renderDirs();
                  showToast('已移除绑定');
                  await hooks.afterBoundDirsChange();
                } catch (e) { showToast('移除失败：' + e.message); }
              },
            },
          })));
      }
    };
    renderDirs();

    const addInput = h('input', { type: 'text', placeholder: '输入完整目录路径，如 C:\\Images\\output', style: 'flex:1;' });
    const addBtn = h('button', {
      class: 'button button-primary', text: '＋添加目录',
      on: {
        click: async () => {
          const p = addInput.value.trim();
          if (!p) { showToast('请输入目录路径'); return; }
          try {
            const r = await setBoundDir(p, 'add');
            currentDirs = r.bound_dirs;
            state.boundDirs = currentDirs;
            addInput.value = '';
            renderDirs();
            showToast('目录已添加并完成扫描');
            await hooks.afterBoundDirsChange();
          } catch (e) { showToast('添加失败：' + e.message); }
        },
      },
    });
    box.appendChild(h('div', { style: 'display:flex;gap:8px;margin-top:10px;', class: 'modal-text-row' },
      h('div', { style: 'flex:1;display:flex;' }, addInput), addBtn));

    box.appendChild(h('h4', { text: '外观与主题', style: 'margin:16px 0 8px;' }));
    const themeSelect = h('select', { style: 'padding:6px 10px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--text);' },
      h('option', { value: 'light', text: '浅色（明亮）', selected: !document.body.classList.contains('dark') }),
      h('option', { value: 'dark', text: '深色（护眼）', selected: document.body.classList.contains('dark') }));
    themeSelect.addEventListener('change', () => {
      applyTheme(themeSelect.value);
      void savePrefs({ theme: themeSelect.value }).catch(() => {});
    });
    box.appendChild(h('div', null, themeSelect));

    const comfyHost = h('div', { id: 'comfySettingsHost' });
    box.appendChild(comfyHost);
    if (hooks.renderComfySettings) hooks.renderComfySettings(comfyHost);

    const versionNote = h('p', { class: 'modal-note', style: 'margin:14px 0 0;', text: `绘匣${state.appVersion ? ` v${state.appVersion}` : ''} · 版本规则：主版本.次版本.修订号（大改动 / 新功能 / 小修复）` });
    box.appendChild(versionNote);
    if (!state.appVersion) {
      void getVersion().then((v) => { if (v?.version) versionNote.textContent = `绘匣 v${v.version} · 版本规则：主版本.次版本.修订号（大改动 / 新功能 / 小修复）`; }).catch(() => {});
    }
  });
}

export function updateThemeButtonText() {
  const btn = document.getElementById('themeToggleBtn');
  if (btn) btn.textContent = document.body.classList.contains('dark') ? '☀ 浅色' : '🌙 深色';
}

export function applyTheme(theme) {
  document.body.classList.toggle('dark', theme === 'dark');
  updateThemeButtonText();
}

// 主题存服务端 app_settings（原生版每次启动端口随机，localStorage 跨重启会丢）
export function applySavedTheme(theme) {
  applyTheme(theme === 'dark' ? 'dark' : 'light');
}
