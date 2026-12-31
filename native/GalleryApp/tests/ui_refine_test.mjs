// UI 回归：ComfyUI 细化闭环的前端接线（不依赖真实 ComfyUI / 不提交任何任务）
// 覆盖：侧栏「细化任务」入口与任务中心弹窗、灯箱「细化 / 放大」按钮与参数弹窗（离线态提示 / 预检按钮 / 提交按钮禁用）、
// 右键菜单「ComfyUI 细化…」、灯箱血缘占位区存在；全程无 JS 异常。
import { resetUi } from './ui_reset.mjs';
const list = await (await fetch(`http://127.0.0.1:${process.env.HUIXIA_DEBUG_PORT || 9333}/json/list`)).json();
const page = list.find(t => t.type === 'page' && (t.url || '').includes('gallery'));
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
    pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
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
const failed = [];

try {
  // 1. 侧栏「细化任务」入口 → 一级任务页面
  results.sidebarEntry = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const btn = document.querySelector('#sideNav [data-view="refine"]');
    if (!btn) return { exists: false };
    btn.click();
    for (let i = 0; i < 30; i++) {
      await sleep(120);
      if (document.getElementById('refineJobsList') && document.getElementById('refineQueuePanel')) break;
    }
    const page = document.getElementById('refineView');
    const listBox = document.getElementById('refineJobsList');
    const queuePanel = document.getElementById('refineQueuePanel');
    return {
      exists: true,
      open: Boolean(page && !page.hidden),
      title: document.getElementById('viewTitle')?.textContent || '',
      hasList: Boolean(listBox),
      hasQueue: Boolean(queuePanel),
      listText: (listBox?.innerText || '').slice(0, 120),
      kpiCount: document.querySelectorAll('#refineView .refine-kpi').length,
    };
  })()`);

  // 1.1 引擎卡片：状态细分、一键导入 / 手动填写、提示标，且不在界面透出底层连接异常原文
  results.servicePanel = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const host = document.getElementById('refineServiceHost');
    if (!host) return { missing: true };
    for (let i = 0; i < 25; i++) { await sleep(200); if (host.querySelector('.refine-service-title')) break; }
    const viewText = document.getElementById('refineView')?.innerText || '';
    const buttons = [...host.querySelectorAll('button')].map((b) => b.textContent.trim());
    const detect = await fetch('/infinite_image_browsing/api/comfy/detect').then((r) => r.json()).catch(() => null);
    const before = {
      state: host.querySelector('.refine-service-state')?.textContent || '',
      buttons,
      kpi: document.getElementById('refineKpiComfy')?.textContent || '',
      tipCount: host.querySelectorAll('.info-tip').length,
      rawErrorLeak: /积极拒绝|ECONNREFUSED|目标计算机|无法连接 ComfyUI：/.test(viewText),
      detectIsArray: Array.isArray(detect?.candidates),
      detectShapeOk: (detect?.candidates || []).every((c) => typeof c.dir === 'string' && typeof c.source === 'string' && c.dir.length > 0),
    };
    // 点一次「一键导入」：只写入测试数据目录里的启动配置，不启动任何进程
    const importBtn = [...host.querySelectorAll('button')].find((b) => b.textContent.trim() === '一键导入');
    importBtn?.click();
    await sleep(1200);
    for (let i = 0; i < 25; i++) { await sleep(200); if (host.querySelector('.refine-service-title')) break; }
    const afterState = host.querySelector('.refine-service-state')?.textContent || '';
    const afterButtons = [...host.querySelectorAll('button')].map((b) => b.textContent.trim());
    return { ...before, clicked: Boolean(importBtn), afterState, afterButtons, stillRendered: Boolean(host.querySelector('.refine-service-title')) };
  })()`);

  // 2. 灯箱「细化 / 放大」按钮 → 细化参数弹窗（离线/在线两种状态都只检查结构，绝不点提交）
  results.lightboxDialog = await evalJs(`(async () => {
    document.querySelector('#sideNav [data-view="album"]').click();
    await new Promise(r => setTimeout(r, 800));
    const cards = Array.from(document.querySelectorAll('#grid [data-fullpath]'));
    if (!cards.length) return { noCards: true };
    const card = cards[0];
    const name = card.dataset.fullpath.split(/[\\\\/]/).pop();
    card.click();
    await new Promise(r => setTimeout(r, 700));
    const btn = document.getElementById('refineBtn');
    const albumActions = document.getElementById('albumActions');
    const visible = Boolean(btn && albumActions && !albumActions.hidden);
    if (!btn) return { visible: false };
    btn.click();
    const modal = document.getElementById('shortcutsModal');
    for (let i = 0; i < 48; i++) {
      await new Promise(r => setTimeout(r, 250));
      const h3 = modal.querySelector('h3')?.textContent || '';
      if (!modal.hidden && h3.startsWith('ComfyUI 细化')) break;
    }
    const h3 = modal.querySelector('h3')?.textContent || '';
    const note = modal.querySelector('.modal-note')?.innerText || '';
    const dialogText = modal.innerText || '';
    const badges = Array.from(modal.querySelectorAll('.badge')).map(b => b.textContent);
    const buttons = Array.from(modal.querySelectorAll('#shortcutsBody button'));
    const tabs = buttons.filter(b => b.textContent.includes('img2img') || b.textContent.includes('upscale'));
    const preflightBtn = buttons.find(b => b.textContent === '预检并预览');
    const submitBtn = buttons.find(b => b.textContent === '提交细化任务');
    return {
      visible, opened: !modal.hidden,
      wide: modal.querySelector('.modal-box')?.classList.contains('wide-modal'),
      title: h3, sourceInTitle: h3.includes(name),
      note: note.slice(0, 180), badges,
      hasOfflineHint: dialogText.includes('离线') || dialogText.includes('未连接'),
      tabs: tabs.map(t => ({ text: t.textContent.slice(0, 48), disabled: t.disabled })),
      hasPreflightBtn: Boolean(preflightBtn),
      submitExists: Boolean(submitBtn), submitDisabled: submitBtn ? submitBtn.disabled : null,
    };
  })()`);

  // 3. 关闭弹窗与灯箱，检查血缘占位元素
  results.closeAndLineage = await evalJs(`(() => {
    const modal = document.getElementById('shortcutsModal');
    if (!modal.hidden) document.getElementById('shortcutsCloseBtn').click();
    const lb = document.getElementById('lightbox');
    if (!lb.hidden) document.getElementById('backBtn').click();
    const lineage = document.getElementById('lbLineage');
    return {
      modalHidden: modal.hidden, lightboxHidden: lb.hidden,
      lineageExists: Boolean(lineage), lineageHidden: lineage ? lineage.hidden : null,
      lineageClass: lineage ? lineage.className : '',
    };
  })()`);

  // 4. 网格右键菜单包含「ComfyUI 细化…」且可打开弹窗
  results.contextMenu = await evalJs(`(async () => {
    await new Promise(r => setTimeout(r, 400));
    const card = document.querySelector('#grid [data-fullpath]');
    const r = card.getBoundingClientRect();
    card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 12, clientY: r.top + 12 }));
    await new Promise(r2 => setTimeout(r2, 180));
    const menuItems = Array.from(document.querySelectorAll('.ctx-menu .ctx-item'));
    const item = menuItems.find(b => b.textContent.includes('ComfyUI 细化'));
    let opened = false; let title = '';
    if (item) {
      item.click();
      const modal = document.getElementById('shortcutsModal');
      for (let i = 0; i < 48; i++) {
        await new Promise(r3 => setTimeout(r3, 250));
        title = modal.querySelector('h3')?.textContent || '';
        if (!modal.hidden && title.startsWith('ComfyUI 细化')) { opened = true; break; }
      }
      if (!modal.hidden) document.getElementById('shortcutsCloseBtn').click();
    } else {
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    }
    return { itemCount: menuItems.length, hasRefineItem: Boolean(item), opened, title };
  })()`);

  // ---- 断言 ----
  const s = results.sidebarEntry || {};
  if (!s.exists) failed.push('侧栏缺少细化任务入口');
  if (!s.open || s.title !== '细化任务') failed.push('细化任务页面未打开或标题异常: ' + JSON.stringify(s));
  if (!s.hasList) failed.push('任务页缺少 #refineJobsList');
  if (!s.hasQueue) failed.push('任务页缺少 #refineQueuePanel');
  if (s.kpiCount !== 4) failed.push('任务页应有 4 个状态概览卡: ' + JSON.stringify(s));

  const sp = results.servicePanel || {};
  const allowedStates = ['待配置', '未运行', '端口被占用', '启动中…', '状态未知', '远程地址'];
  if (sp.missing) failed.push('任务页缺少引擎卡片');
  else {
    if (!sp.buttons?.includes('一键导入')) failed.push('引擎卡片缺少「一键导入」: ' + JSON.stringify(sp.buttons));
    if (!sp.buttons?.includes('手动填写')) failed.push('引擎卡片缺少「手动填写」: ' + JSON.stringify(sp.buttons));
    if (!(sp.tipCount >= 1)) failed.push('引擎卡片缺少操作说明提示标');
    if (sp.rawErrorLeak) failed.push('界面透出了底层连接异常原文');
    if (!sp.detectIsArray || !sp.detectShapeOk) failed.push('探测接口返回结构异常');
    if (!sp.clicked) failed.push('未能点击「一键导入」');
    if (!sp.stillRendered) failed.push('一键导入后引擎卡片未恢复渲染');
    const online = /^在线/.test(sp.state || '');
    if (!online && !allowedStates.includes(sp.state)) failed.push('引擎状态文案不在允许集合内: ' + JSON.stringify(sp.state));
    if (!online && !allowedStates.includes(sp.afterState || '')) failed.push('导入后引擎状态文案不在允许集合内: ' + JSON.stringify(sp.afterState));
  }

  const d = results.lightboxDialog || {};
  if (!d.visible) failed.push('灯箱未显示「细化 / 放大」按钮');
  if (!d.opened) failed.push('细化弹窗未打开: ' + JSON.stringify(d));
  if (!d.wide) failed.push('细化弹窗未使用宽弹窗');
  if (!d.sourceInTitle) failed.push('细化弹窗标题未包含源图名');
  if (!d.hasPreflightBtn) failed.push('细化弹窗缺少「预检并预览」按钮');
  if (!d.submitExists || d.submitDisabled !== true) failed.push('「提交细化任务」按钮应默认禁用');
  if ((d.tabs || []).length !== 2) failed.push('应有两个模式按钮（img2img / upscale），实际: ' + JSON.stringify(d.tabs));
  const offline = (d.badges || []).some(b => b.includes('未连接'));
  if (offline) {
    if (!(d.tabs || []).every(t => t.disabled)) failed.push('ComfyUI 离线时两个模式按钮都应禁用: ' + JSON.stringify(d.tabs));
    if (!d.hasOfflineHint) failed.push('ComfyUI 离线时应提示离线/未连接说明');
  } else if (!(d.tabs || []).some(t => !t.disabled)) failed.push('ComfyUI 在线时至少应有一个可用模式');

  const c = results.closeAndLineage || {};
  if (!c.modalHidden || !c.lightboxHidden) failed.push('弹窗或灯箱未能关闭: ' + JSON.stringify(c));
  if (!c.lineageExists || c.lineageHidden !== true) failed.push('血缘占位区异常: ' + JSON.stringify(c));

  const m = results.contextMenu || {};
  if (!m.hasRefineItem) failed.push('右键菜单缺少「ComfyUI 细化…」');
  if (!m.opened) failed.push('右键菜单点击后未打开细化弹窗');
} catch (e) {
  results.error = e.message;
}

console.log(JSON.stringify({ results, jsErrors, failed }, null, 2));
ws.close();
process.exit(jsErrors.length || results.error || failed.length ? 1 : 0);