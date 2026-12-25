// UI 回归测试公共复位：重新加载页面，清掉上一套测试残留的筛选、视图、分组、弹窗与批量选择状态，
// 避免多套 UI 测试连续执行时相互污染（此前需每套前手动重启应用）。
export async function resetUi(send, evalJs) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const token = 'reset_' + Date.now() + '_' + Math.random().toString(36).slice(2);
  try { await evalJs(`window.__uiResetToken = ${JSON.stringify(token)}`); } catch {}
  await send('Page.reload', { ignoreCache: true });
  // 窗口被最小化/遮挡时 WebView2 会把页面标为 hidden，Page.captureScreenshot 会一直挂起；
  // 开启焦点模拟让页面保持 visible，无论窗口在前台还是后台都能稳定截图与测试。
  try { await send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch {}
  let ready = false;
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    try {
      const raw = await evalJs(`JSON.stringify({
        token: typeof window.__uiResetToken === 'undefined' ? 'gone' : window.__uiResetToken,
        ready: document.readyState === 'complete'
          && !!document.querySelector('#sideNav [data-view="album"]')
          && document.querySelectorAll('#grid [data-fullpath]').length > 0
          && (document.getElementById('stat')?.textContent || '').includes('张')
          && !(document.getElementById('stat')?.textContent || '').includes('正在加载')
          && [...document.querySelectorAll('#lightbox, #shortcutsModal, #formModal, #confirmDialog, #compareModal')].every((el) => !el || el.hidden)
          && !document.body.classList.contains('focus-mode')
          && !document.querySelector('#activeChips .filter-chip')
          && !document.querySelector('#grid .lora-group-heading')
      })`);
      const state = JSON.parse(raw);
      if (state.token === 'gone' && state.ready) { ready = true; break; }
    } catch {}
  }
  if (!ready) throw new Error('resetUi: 页面重载后未在 20 秒内恢复到干净的「全部图片」初始状态');
  await sleep(250);
}