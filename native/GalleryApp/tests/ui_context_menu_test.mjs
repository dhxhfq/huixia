// 右键菜单与多选删除 UI 回归：网格/列表右键菜单、Ctrl 多选自动进入批量、批量移到回收站并恢复
// 用法：node tests/ui_context_menu_test.mjs（需先以 --remote-debugging-port=9333 启动绘匣）
import { resetUi } from './ui_reset.mjs';
const list = await (await fetch(`http://127.0.0.1:${process.env.HUIXIA_DEBUG_PORT || 9333}/json/list`)).json();
const page = list.find(t => t.type === 'page' && (t.url || '').includes('gallery'));
if (!page) { console.error('NO_PAGE_TARGET', JSON.stringify(list)); process.exit(1); }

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
    const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)); } }, 40000);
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

let results = {};
try {
  // 1. 网格单张右键菜单 + Esc 关闭
  results.gridSingle = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const norm = (el) => (el?.textContent || '').replace(/\\s+/g, '');
    const card = document.querySelector('#grid [data-fullpath]');
    const rect = card.getBoundingClientRect();
    card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: rect.left + 24, clientY: rect.top + 24 }));
    await sleep(80);
    const menu = document.querySelector('.ctx-menu');
    const labels = menu ? [...menu.querySelectorAll('.ctx-item')].map(norm) : [];
    const mr = menu ? menu.getBoundingClientRect() : null;
    const inView = !!mr && mr.left >= 0 && mr.top >= 0 && mr.right <= innerWidth && mr.bottom <= innerHeight;
    const header = norm(menu?.querySelector('.ctx-header'));
    const hasItems = ['打开', '打开所在文件夹', '收藏', '设为状态', '选中此图（进入多选）', '移到回收站'].every(t => labels.some(x => x.includes(t)));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(40);
    return { menuOpen: !!menu, header, labels, hasItems, inView, escapeClosed: !document.querySelector('.ctx-menu') };
  })()`);

  // 2. 列表视图：首列复选框自动进入批量 + 列表右键菜单
  results.list = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const norm = (el) => (el?.textContent || '').replace(/\\s+/g, '');
    document.getElementById('viewModeBtn').click();
    await sleep(700);
    const row = document.querySelector('#listWrap tr[data-fullpath]');
    const cb = row?.querySelector('input[type="checkbox"]');
    cb?.click();
    await sleep(120);
    const barVisible = !document.getElementById('batchBar').hidden;
    const selected = document.querySelectorAll('#listWrap tr[data-fullpath].is-selected').length;
    const batchBtnText = norm(document.getElementById('batchBtn'));
    document.getElementById('batchBtn').click();
    await sleep(80);
    const afterExit = !document.getElementById('batchBar').hidden;
    const row2 = document.querySelectorAll('#listWrap tr[data-fullpath]')[1];
    const r = row2.getBoundingClientRect();
    row2.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 30, clientY: r.top + 10 }));
    await sleep(80);
    const menu = document.querySelector('.ctx-menu');
    const labels = menu ? [...menu.querySelectorAll('.ctx-item')].map(norm) : [];
    const header = norm(menu?.querySelector('.ctx-header'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(40);
    document.getElementById('viewModeBtn').click();
    await sleep(700);
    return {
      rowFound: !!row, checkboxEnteredBatch: barVisible, selected, batchBtnText,
      exitClosedBar: !afterExit, menuOpen: !!menu, header,
      singleItems: labels.some(x => x === '打开') && labels.some(x => x === '移到回收站'),
      escapeClosed: !document.querySelector('.ctx-menu'), gridBack: document.querySelectorAll('#grid [data-fullpath]').length > 0,
    };
  })()`);

  // 3. Ctrl 多选 -> 批量工具栏 -> 右键批量移到回收站（取消一次 + 确认一次）-> 回收站右键恢复
  results.multi = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const norm = (el) => (el?.textContent || '').replace(/\\s+/g, '');
    const total = async () => (await (await fetch('/infinite_image_browsing/api/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: 1, offset: 0 }),
    })).json()).total;
    const waitFor = async (fn, ms = 6000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch {} await sleep(120); }
      return false;
    };
    const click = (el, init = {}) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
    const rightClick = (el) => {
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 20, clientY: r.top + 20 }));
    };
    const beforeTotal = await total();
    click(document.querySelectorAll('#grid [data-fullpath]')[0], { ctrlKey: true });
    await sleep(100);
    click(document.querySelectorAll('#grid [data-fullpath]')[1], { ctrlKey: true });
    await sleep(120);
    const barVisible = !document.getElementById('batchBar').hidden;
    const selected = document.querySelectorAll('#grid [data-fullpath].is-selected').length;
    const statText = norm(document.getElementById('batchStat'));

    rightClick(document.querySelector('#grid [data-fullpath].is-selected'));
    await sleep(80);
    const menu1 = document.querySelector('.ctx-menu');
    const header1 = norm(menu1?.querySelector('.ctx-header'));
    const delBtn = [...(menu1?.querySelectorAll('button.ctx-item') || [])].find(b => norm(b).includes('移到回收站（2张）'));
    delBtn?.click();
    await sleep(150);
    const confirmTitle1 = norm(document.getElementById('confirmTitle'));
    const confirmOpen1 = !document.getElementById('confirmDialog').hidden;
    document.getElementById('confirmCancelBtn').click();
    await sleep(150);
    const afterCancelTotal = await total();
    const stillSelected = document.querySelectorAll('#grid [data-fullpath].is-selected').length;

    rightClick(document.querySelector('#grid [data-fullpath].is-selected'));
    await sleep(80);
    const delBtn2 = [...(document.querySelector('.ctx-menu')?.querySelectorAll('button.ctx-item') || [])].find(b => norm(b).includes('移到回收站（2张）'));
    delBtn2?.click();
    await sleep(150);
    document.getElementById('confirmOkBtn').click();
    const moved = await waitFor(async () => (await total()) === beforeTotal - 2);
    await sleep(300);
    const afterMoveTotal = await total();
    const recycleCountAfterMove = norm(document.getElementById('recycleCount'));
    const barHiddenAfterMove = document.getElementById('batchBar').hidden;
    const menuClosedAfterAction = !document.querySelector('.ctx-menu');

    document.querySelector('#sideNav [data-view="recycle"]').click();
    await sleep(900);
    const recycleCards = [...document.querySelectorAll('#grid [data-fullpath]')];
    const backButtons = [...document.querySelectorAll('#topbar button')]
      .filter(b => !b.closest('[hidden]') && b.offsetParent !== null && /返回全部图片|backAlbumBtn/.test(b.id + ' ' + b.textContent))
      .map(b => b.id);
    const recycleTipVisible = Boolean(document.getElementById('recycleTitleTip') && !document.getElementById('recycleTitleTip').hidden);
    rightClick(recycleCards[0]);
    await sleep(80);
    const recycleMenu = document.querySelector('.ctx-menu');
    const recycleLabels = recycleMenu ? [...recycleMenu.querySelectorAll('.ctx-item')].map(norm) : [];
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(60);

    click(document.querySelectorAll('#grid [data-fullpath]')[0], { ctrlKey: true });
    await sleep(100);
    click(document.querySelectorAll('#grid [data-fullpath]')[1], { ctrlKey: true });
    await sleep(120);
    const recycleSelected = document.querySelectorAll('#grid [data-fullpath].is-selected').length;
    const recycleDock = document.getElementById('batchBar')?.classList.contains('is-recycle-dock');
    rightClick(document.querySelector('#grid [data-fullpath].is-selected'));
    await sleep(80);
    const menu2 = document.querySelector('.ctx-menu');
    const recycleHeader = norm(menu2?.querySelector('.ctx-header'));
    const restoreBtn = [...(menu2?.querySelectorAll('button.ctx-item') || [])].find(b => /恢复(选中|原位置)（2\\s*张）/.test(norm(b)));
    restoreBtn?.click();
    await sleep(150);
    const confirmTitle2 = norm(document.getElementById('confirmTitle'));
    document.getElementById('confirmOkBtn').click();
    const restored = await waitFor(async () => (await total()) === beforeTotal);
    await sleep(500);
    const afterRestoreTotal = await total();
    const recycleCountAfterRestore = norm(document.getElementById('recycleCount'));

    document.querySelector('#sideNav [data-view="album"]').click();
    await sleep(900);
    const albumCards = document.querySelectorAll('#grid [data-fullpath]').length;
    return {
      beforeTotal, barVisible, selected, statText, header1,
      confirmOpen1, confirmTitle1, afterCancelTotal, stillSelected,
      moved, afterMoveTotal, recycleCountAfterMove, barHiddenAfterMove, menuClosedAfterAction,
      recycleCards: recycleCards.length, recycleHeader, backButtons, recycleTipVisible,
      recycleDock,
      recycleHasRestore: recycleLabels.some(x => x === '恢复原位置') || recycleLabels.some(x => x.startsWith('恢复原位置')),
      recycleHasPurge: recycleLabels.some(x => x === '永久删除') || recycleLabels.some(x => x.startsWith('永久删除')),
      recycleSelected, confirmTitle2, restored, afterRestoreTotal, recycleCountAfterRestore, albumCards,
    };
  })()`);
} catch (error) {
  console.error('TEST ERROR:', error.message);
  results.error = error.message;
}

console.log(JSON.stringify({ results, jsErrors }, null, 2));
ws.close();
const g = results.gridSingle || {};
const l = results.list || {};
const m = results.multi || {};
const ok = !results.error
  && g.menuOpen && g.hasItems && g.inView && g.escapeClosed
  && l.rowFound && l.checkboxEnteredBatch && l.selected === 1 && l.exitClosedBar && l.menuOpen && l.singleItems && l.escapeClosed && l.gridBack
  && m.beforeTotal === 220 && m.barVisible && m.selected === 2 && m.header1.includes('已选2张图片')
  && m.confirmOpen1 && m.confirmTitle1 === '批量移到回收站' && m.afterCancelTotal === 220 && m.stillSelected === 2
  && m.moved && m.afterMoveTotal === 218 && m.recycleCountAfterMove === '2' && m.barHiddenAfterMove && m.menuClosedAfterAction
  && m.recycleCards === 2 && m.recycleHasRestore && m.recycleHasPurge
  && Array.isArray(m.backButtons) && m.backButtons.length === 0 && m.recycleTipVisible && m.recycleDock
  && m.recycleSelected === 2 && m.recycleHeader.includes('已选2张图片') && m.confirmTitle2 === '批量恢复原位置'
  && m.restored && m.afterRestoreTotal === 220 && m.recycleCountAfterRestore === '0' && m.albumCards > 0
  && jsErrors.length === 0;
if (!ok) { console.error('UI CONTEXT MENU TEST FAILED'); process.exit(1); }
console.log('UI CONTEXT MENU TEST PASS');
process.exit(0);