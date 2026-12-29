// v1.5.0 新功能 UI 回归：智能相册、重复与变体、配方变量填充、模型健康检查、细化队列面板、批量细化入口、对比滑动/差分模式
import { resetUi } from './ui_reset.mjs';

const list = await (await fetch(`http://127.0.0.1:${process.env.HUIXIA_DEBUG_PORT || 9333}/json/list`)).json();
const page = list.find((t) => t.type === 'page' && (t.url || '').includes('gallery'));
if (!page) { console.error('NO PAGE'); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
const jsErrors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data.toString());
  if (msg.method === 'Runtime.exceptionThrown') jsErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
};
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
function send(method, params = {}) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)); } }, 25000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
  });
}
async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('JS exception: ' + JSON.stringify(r.exceptionDetails));
  return r.result.value;
}

await send('Runtime.enable');
await send('Page.enable');
await resetUi(send, evalJs);
const results = {};

try {
  // 1. 智能相册：保存当前筛选 → 清空关键词 → 点开智能相册应恢复关键词并动态检索 → 删除
  results.smartAlbum = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.getElementById('q').value = '夜景';
    await sleep(250);
    document.getElementById('saveSmartBtn').click();
    await sleep(450);
    const inp = document.querySelector('#formModalBody input');
    inp.value = 'UI智能相册_临时';
    document.getElementById('formModalOk').click();
    await sleep(1000);
    const labels = () => [...document.querySelectorAll('#smartAlbumList .col-label')].map((b) => b.textContent);
    const created = labels().includes('UI智能相册_临时');
    document.getElementById('q').value = '';
    const label = [...document.querySelectorAll('#smartAlbumList .col-label')].find((b) => b.textContent === 'UI智能相册_临时');
    label?.click();
    await sleep(1400);
    const restoredKeyword = document.getElementById('q').value;
    const stat = document.getElementById('stat').textContent;
    const row = [...document.querySelectorAll('#smartAlbumList .col-item')].find((r) => r.textContent.includes('UI智能相册_临时'));
    row?.querySelector('.col-action[title="删除智能相册"]')?.click();
    await sleep(400);
    document.getElementById('confirmOkBtn')?.click();
    await sleep(900);
    const deleted = !labels().includes('UI智能相册_临时');
    document.getElementById('clearBtn').click();
    await sleep(900);
    return { created, restoredKeyword, stat, deleted };
  })()`);
  if (!results.smartAlbum?.created || results.smartAlbum.restoredKeyword !== '夜景' || !results.smartAlbum.deleted) throw new Error('smart album flow failed: ' + JSON.stringify(results.smartAlbum));

  // 2. 重复与变体整理视图
  results.duplicates = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#sideNav [data-view="duplicates"]').click();
    await sleep(1600);
    const section = document.getElementById('duplicatesView');
    const visible = !section.hidden;
    const tabs = [...section.querySelectorAll('.snippet-cat-tabs button')].map((b) => b.textContent);
    const hasToolbar = !!section.querySelector('.module-toolbar');
    const hasScan = section.innerHTML.includes('重新扫描哈希');
    document.querySelector('#sideNav [data-view="album"]').click();
    await sleep(1000);
    return { visible, tabs, hasToolbar, hasScan };
  })()`);
  if (!results.duplicates?.visible || results.duplicates.tabs.length !== 3 || !results.duplicates.hasScan) throw new Error('duplicates view failed: ' + JSON.stringify(results.duplicates));

  // 3. 配方变量占位符填充 + 单条配方 JSON 复制按钮
  results.recipeVars = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await fetch('/infinite_image_browsing/api/recipes/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'UI变量配方_临时', positive: 'a {{主题}}, cinematic light', negative: '', params: { steps: 8 }, loras: [], favorite: false, note: '' }),
    });
    document.querySelector('#sideNav [data-view="recipes"]').click();
    await sleep(1200);
    const btn = [...document.querySelectorAll('#recipesView button')].find((b) => b.textContent.includes('填充变量'));
    const hasCopyJson = [...document.querySelectorAll('#recipesView button')].some((b) => b.textContent === '复制 JSON');
    btn?.click();
    await sleep(400);
    const input = document.querySelector('#shortcutsBody .form-field input');
    if (input) { input.value = '樱花'; input.dispatchEvent(new Event('input', { bubbles: true })); }
    await sleep(200);
    const preview = document.querySelector('#shortcutsBody textarea')?.value || '';
    document.getElementById('shortcutsCloseBtn').click();
    return { hasFillBtn: !!btn, hasCopyJson, preview };
  })()`);
  if (!results.recipeVars?.hasFillBtn || !results.recipeVars.hasCopyJson || !results.recipeVars.preview.includes('樱花') || results.recipeVars.preview.includes('{{主题}}')) {
    throw new Error('recipe vars flow failed: ' + JSON.stringify(results.recipeVars));
  }

  // 4. 使用统计：模型健康检查按钮（未启动 ComfyUI 时也要优雅提示）
  results.health = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#sideNav [data-view="analytics"]').click();
    await sleep(1200);
    const overview = {
      kpiCount: document.querySelectorAll('#analyticsView .kpi-card').length,
      trendCols: document.querySelectorAll('#analyticsView .trend-col').length,
      legendRows: document.querySelectorAll('#analyticsView .legend-row').length,
      rankRows: document.querySelectorAll('#analyticsView .rank-row').length,
      duplicateTooltips: [...document.querySelectorAll('.info-tip')].filter((e) => e.hasAttribute('title')).length,
      mainOverflowX: getComputedStyle(document.querySelector('#workspaceContent')).overflowX,
    };
    if (overview.kpiCount !== 4 || overview.trendCols !== 14 || overview.legendRows < 6 || overview.duplicateTooltips !== 0 || overview.mainOverflowX !== 'hidden') {
      throw new Error('analytics overview layout failed: ' + JSON.stringify(overview));
    }
    const btn = [...document.querySelectorAll('#analyticsView button')].find((b) => b.textContent === '开始检查');
    btn?.click();
    let text = '';
    for (let i = 0; i < 40; i++) {
      await sleep(300);
      text = document.querySelector('#analyticsView')?.innerText || '';
      if (!text.includes('正在检查') && /无法检查|全部可用|发现 \d+ 项缺失|检查失败/.test(text)) break;
    }
    return { hasBtn: !!btn, showsResult: /无法检查|全部可用|发现 \d+ 项缺失|检查失败/.test(text), text: text.slice(-220) };
  })()`);
  if (!results.health?.hasBtn || !results.health.showsResult) throw new Error('health check UI failed: ' + JSON.stringify(results.health));

  // 5. 细化任务弹窗：ComfyUI 实时队列只读面板
  results.queuePanel = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#sideNav [data-action="refine"]').click();
    let panel = null;
    for (let i = 0; i < 40; i++) {
      await sleep(300);
      panel = document.getElementById('refineQueuePanel');
      if (panel) break;
    }
    const text = panel?.innerText || '';
    document.getElementById('shortcutsCloseBtn').click();
    return { exists: !!panel, text: text.slice(0, 160) };
  })()`);
  if (!results.queuePanel?.exists || !/ComfyUI|实时队列|未连接/.test(results.queuePanel.text)) throw new Error('queue panel UI failed: ' + JSON.stringify(results.queuePanel));

  // 6. 批量细化入口弹窗
  results.batchDialog = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#sideNav [data-view="album"]').click();
    await sleep(1100);
    const cards = document.querySelectorAll('#grid [data-fullpath]');
    cards[0].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    cards[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    await sleep(300);
    document.getElementById('batchRefineBtn')?.click();
    await sleep(1000);
    const modalOpen = !document.getElementById('shortcutsModal').hidden;
    const bodyText = document.getElementById('shortcutsBody')?.innerText || '';
    const modalTitle = document.querySelector('#shortcutsModal h3')?.textContent || '';
    const selects = document.querySelectorAll('#shortcutsBody select').length;
    document.getElementById('shortcutsCloseBtn').click();
    document.getElementById('batchBackBtn')?.click();
    await sleep(300);
    return { modalOpen, modalTitle, hasTitle: modalTitle.includes('批量细化'), hasStart: bodyText.includes('开始预检并提交'), selects };
  })()`);
  if (!results.batchDialog?.modalOpen || !results.batchDialog.hasTitle || !results.batchDialog.hasStart || results.batchDialog.selects < 2) {
    throw new Error('batch refine dialog UI failed: ' + JSON.stringify(results.batchDialog));
  }

  // 7. 对比弹窗：滑动对比 + 像素差分
  results.compareModes = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const cards = document.querySelectorAll('#grid [data-fullpath]');
    cards[0].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    cards[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    await sleep(300);
    document.getElementById('batchCompareBtn').click();
    await sleep(1400);
    const splitPanes = document.querySelectorAll('#compareModalBox .compare-pane').length;
    document.querySelector('#compareModalBox [data-compare-mode="slider"]').click();
    await sleep(500);
    const sliderStage = !!document.querySelector('#compareModalBox .compare-slider-stage');
    const sliderImgs = document.querySelectorAll('#compareModalBox .compare-slider-stage img').length;
    const range = document.querySelector('#compareModalBox .compare-slider-range');
    range.value = '30'; range.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    const clip = document.querySelector('#compareModalBox .compare-slider-top')?.style.clipPath || '';
    document.querySelector('#compareModalBox [data-compare-mode="diff"]').click();
    let diffOk = false, canvasW = 0, note = '';
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const canvas = document.querySelector('#compareModalBox .compare-diff-canvas');
      canvasW = canvas?.width || 0;
      note = document.querySelector('#compareModalBox .compare-diff-wrap')?.parentElement?.innerText || '';
      if (canvasW > 0 && /差异像素占比|差分计算失败/.test(note)) { diffOk = note.includes('差异像素占比'); break; }
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(200);
    document.getElementById('batchBackBtn')?.click();
    await sleep(300);
    return { splitPanes, sliderStage, sliderImgs, clip, diffOk, canvasW, note: note.slice(0, 80) };
  })()`);
  if (results.compareModes?.splitPanes !== 2 || !results.compareModes.sliderStage || results.compareModes.sliderImgs !== 2 || !results.compareModes.clip.includes('70%') || !results.compareModes.diffOk) {
    throw new Error('compare modes UI failed: ' + JSON.stringify(results.compareModes));
  }
} catch (e) {
  results.error = e.message;
} finally {
  try {
    await evalJs(`(async () => {
      const r = await fetch('/infinite_image_browsing/api/recipes?keyword=' + encodeURIComponent('UI变量配方_临时')).then((x) => x.json());
      for (const x of (r.recipes || [])) {
        await fetch('/infinite_image_browsing/api/recipes/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: x.id }) });
      }
    })()`);
  } catch { /* 清理尽力而为 */ }
}

console.log(JSON.stringify({ results, jsErrors }, null, 2));
ws.close();
process.exit(jsErrors.length || results.error ? 1 : 0);