import { getPrefs, getScanDirs, getVersion, savePrefs, setBoundDir } from './api.js';
import { state } from './state.js';
import { h, clear, infoTip } from './dom.js';
import { askConfirm, showToast } from './view.js';
import { openCustomModal } from './modal.js';

let hooks = { afterBoundDirsChange: async () => {} };

export function initSettings(outerHooks) {
  hooks = { ...hooks, ...outerHooks };
}

export async function openSettingsDialog() {
  const normDir = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();
  const prefs = await getPrefs().catch(() => null);
  const refinedKey = normDir(prefs?.refined_dir || '');
  // 细化结果目录由程序自动托管，不属于用户手动添加的扫描目录，设置里不展示也不允许移除
  const isAutoManaged = (d) => Boolean(refinedKey) && normDir(d) === refinedKey;
  const scanDirs = (await getScanDirs()).filter((d) => !isAutoManaged(d));
  let currentDirs = scanDirs;

  openCustomModal('设置', (box) => {
    const scanSection = h('section', { class: 'settings-section' });
    scanSection.appendChild(h('div', { class: 'settings-section-head' },
      h('span', { text: '扫描目录' }),
      infoTip('添加目录会立即扫描 PNG 入库；移除只取消扫描绑定，不删除硬盘原文件，评分与备注也会保留（重新绑定后恢复）。回收站目录不可绑定。')));
    const listHost = h('div', { class: 'settings-dir-list' });
    scanSection.appendChild(listHost);

    const renderDirs = () => {
      clear(listHost);
      for (const d of currentDirs) {
        listHost.appendChild(h('div', { class: 'snippet-item', title: d },
          h('span', { text: d, style: 'word-break:break-all;' }),
          h('button', {
            text: '移除',
            on: {
              click: async () => {
                if (!await askConfirm(`取消绑定目录：\n${d}\n\n图片仅从当前索引隐藏（硬盘原图不删），确定移除吗？`, '移除扫描目录', '移除')) return;
                try {
                  const r = await setBoundDir(d, 'remove');
                  currentDirs = (r.bound_dirs || []).filter((x) => !isAutoManaged(x));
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

    const addInput = h('input', { type: 'text', placeholder: '输入图片目录完整路径，如 C:\\Images\\output', style: 'flex:1;min-width:0;', 'aria-label': '图片目录完整路径' });
    const addBtn = h('button', {
      class: 'button button-primary', text: '添加',
      on: {
        click: async () => {
          const p = addInput.value.trim();
          if (!p) { showToast('请输入目录路径'); return; }
          try {
            const r = await setBoundDir(p, 'add');
            currentDirs = (r.bound_dirs || []).filter((x) => !isAutoManaged(x));
            state.boundDirs = currentDirs;
            addInput.value = '';
            renderDirs();
            showToast('目录已添加并完成扫描');
            await hooks.afterBoundDirsChange();
          } catch (e) { showToast('添加失败：' + e.message); }
        },
      },
    });
    scanSection.appendChild(h('div', { class: 'settings-add-row' }, addInput, addBtn));
    box.appendChild(scanSection);

    const appearance = h('section', { class: 'settings-section settings-row' },
      h('span', { class: 'settings-row-label', text: '外观' }));
    const themeSelect = h('select', { 'aria-label': '外观主题' },
      h('option', { value: 'light', text: '浅色', selected: !document.body.classList.contains('dark') }),
      h('option', { value: 'dark', text: '深色', selected: document.body.classList.contains('dark') }));
    themeSelect.addEventListener('change', () => {
      applyTheme(themeSelect.value);
      void savePrefs({ theme: themeSelect.value }).catch(() => {});
    });
    appearance.appendChild(themeSelect);
    box.appendChild(appearance);

    // 普通用户不需要频繁改的连接配置，默认收起，避免设置弹窗一打开全是技术说明
    const comfyHost = h('div', { id: 'comfySettingsHost' });
    const comfyDetails = h('details', { class: 'settings-advanced' },
      h('summary', { title: '点击展开：配置绘匣连接的 ComfyUI 地址（不修改 ComfyUI 配置，不重启 ComfyUI）' }, 'ComfyUI 连接（高级）'),
      comfyHost);
    box.appendChild(comfyDetails);
    if (hooks.renderComfySettings) hooks.renderComfySettings(comfyHost);

    const versionNote = h('p', { class: 'settings-version', text: `绘匣${state.appVersion ? ` v${state.appVersion}` : ''}` });
    box.appendChild(versionNote);
    if (!state.appVersion) {
      void getVersion().then((v) => { if (v?.version) versionNote.textContent = `绘匣 v${v.version}`; }).catch(() => {});
    }
  });
}

export function updateThemeButtonText() {
  const btn = document.getElementById('themeToggleBtn');
  if (btn) btn.textContent = document.body.classList.contains('dark') ? '浅色' : '深色';
}

export function applyTheme(theme) {
  document.body.classList.toggle('dark', theme === 'dark');
  updateThemeButtonText();
}

// 主题存服务端 app_settings（原生版每次启动端口随机，localStorage 跨重启会丢）
export function applySavedTheme(theme) {
  applyTheme(theme === 'dark' ? 'dark' : 'light');
}
