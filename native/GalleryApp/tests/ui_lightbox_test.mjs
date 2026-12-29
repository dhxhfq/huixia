// 灯箱缩放与单张移出后连续浏览 UI 回归
// 用法：node tests/ui_lightbox_test.mjs（需先以 --remote-debugging-port=9333 启动绘匣）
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
  // 1. 灯箱缩放：滚轮 / 按钮 / 双击 / 键盘 / 1:1 / 切图复位
  results.zoom = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const norm = (el) => (el?.textContent || '').replace(/\\s+/g, '');
    const scaleOf = () => {
      const t = document.getElementById('lbImg').style.transform || '';
      const m = t.match(/scale\\(([0-9.]+)\\)/);
      return m ? Number(m[1]) : 1;
    };
    const key = (k) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    document.querySelector('#grid [data-fullpath]').click();
    await sleep(800);
    const img = document.getElementById('lbImg');
    const stage = document.getElementById('lbStage');
    const initial = {
      open: !document.getElementById('lightbox').hidden,
      stage: !!stage,
      bar: !!document.getElementById('lbZoomBar'),
      label: norm(document.getElementById('lbZoomLabel')),
      scale: scaleOf(),
      outDisabled: document.getElementById('zoomOutBtn').disabled,
      fitDisabled: document.getElementById('zoomFitBtn').disabled,
      actualDisabled: document.getElementById('zoomActualBtn').disabled,
      natural: [img.naturalWidth, img.naturalHeight],
      hasCloseBtn: !!document.getElementById('closeBtn'),
      navInStage: document.getElementById('prevBtn').parentElement === stage && document.getElementById('nextBtn').parentElement === stage,
      navAligned: (() => {
        const sr = stage.getBoundingClientRect();
        const pr = document.getElementById('prevBtn').getBoundingClientRect();
        const nr = document.getElementById('nextBtn').getBoundingClientRect();
        const dr = document.querySelector('.detail-panel').getBoundingClientRect();
        return pr.left >= sr.left && nr.right <= sr.right && nr.right <= dr.left + 1
          && Math.abs((pr.top + pr.height / 2) - (sr.top + sr.height / 2)) < 2
          && Math.abs((nr.top + nr.height / 2) - (sr.top + sr.height / 2)) < 2;
      })(),
      zoomBarOutside: (() => {
        const sr = stage.getBoundingClientRect();
        const br = document.getElementById('lbZoomBar').getBoundingClientRect();
        return br.top >= sr.bottom - 0.5 && br.bottom <= innerHeight + 1;
      })(),
      dockLayout: (() => {
        const dock = document.getElementById('albumActions');
        const directIds = ['refineBtn', 'remixBtn', 'favImageBtn', 'toRecycleBtn', 'compareCurrentBtn', 'saveRecipeBtn'];
        const groupedIds = ['copyAllBtn', 'copyWorkflowBtn', 'exportWorkflowBtn', 'viewWorkflowNodesBtn', 'findSimilarClusterBtn', 'cleanExportBtn', 'openBtn', 'folderBtn'];
        const visible = (id) => {
          const r = document.getElementById(id).getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        return {
          visible: Boolean(dock && !dock.hidden) && directIds.every(visible),
          groupedInDom: groupedIds.every((id) => Boolean(document.getElementById(id))),
          backInTopbar: document.getElementById('backBtn').parentElement.classList.contains('lb-topbar'),
        };
      })(),
    };
    const r = stage.getBoundingClientRect();
    stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
    await sleep(80);
    const afterWheel = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')), outDisabled: document.getElementById('zoomOutBtn').disabled, fitDisabled: document.getElementById('zoomFitBtn').disabled };
    document.getElementById('zoomInBtn').click();
    await sleep(80);
    const afterBtnIn = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')) };
    document.getElementById('zoomOutBtn').click();
    await sleep(80);
    const afterBtnOut = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')) };
    img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    await sleep(100);
    const afterDblFit = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')), fitDisabled: document.getElementById('zoomFitBtn').disabled };
    img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    await sleep(100);
    const afterDblZoom = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')) };
    key('+');
    await sleep(80);
    const afterPlus = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')) };
    key('-');
    await sleep(80);
    const afterMinus = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')) };
    document.getElementById('zoomActualBtn').click();
    await sleep(100);
    const afterActual = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')), transform: img.style.transform || '' };
    key('r');
    await sleep(60);
    img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    await sleep(100);
    const beforeNext = { scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')) };
    key('ArrowRight');
    await sleep(700);
    const afterNext = { title: norm(document.getElementById('lbTitle')), scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')), transform: img.style.transform || '' };
    // 点空白退出必须是一次真实按压（pointerdown + click）落在空白上
    const tap = (el, x, y) => {
      if (el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: x, clientY: y })) === false) return;
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    };
    // 放大后单击图片（不拖动）：不应误关灯箱
    document.getElementById('zoomInBtn').click();
    await sleep(80);
    document.getElementById('zoomInBtn').click();
    await sleep(80);
    const zr = img.getBoundingClientRect();
    tap(img, zr.left + zr.width / 2, zr.top + zr.height / 2);
    await sleep(150);
    const imageTapKeptOpen = !document.getElementById('lightbox').hidden;
    // 点详情面板空白：不应关闭
    const panel = document.querySelector('.detail-panel');
    const pr = panel.getBoundingClientRect();
    tap(panel, pr.left + 8, pr.bottom - 6);
    await sleep(120);
    const panelTapKeptOpen = !document.getElementById('lightbox').hidden;
    // 点缩放工具条两侧的空白留白：应关闭
    const bar = document.getElementById('lbZoomBar').getBoundingClientRect();
    const viewer = document.querySelector('.lightbox-viewer').getBoundingClientRect();
    const blankBesideBar = document.elementFromPoint(viewer.left + 12, bar.top + bar.height / 2);
    const blankTarget = blankBesideBar ? (blankBesideBar.id || blankBesideBar.className || blankBesideBar.tagName) + '' : '';
    let guard = null;
    if (blankBesideBar) {
      tap(blankBesideBar, viewer.left + 12, bar.top + bar.height / 2);
      await sleep(200);
      // 工具条两侧留白也算空白：应能关闭
      const blankGone = document.getElementById('lightbox').hidden;
      // 刚从“点空白关闭”起 400ms 内落在底层卡片上的点击应被吞掉，防止连点/双击立刻又把灯箱打开
      let guarded = null, reopenedAfterGuard = null;
      if (blankGone) {
        const firstCard = document.querySelector('#grid [data-fullpath]');
        firstCard.click();
        await sleep(120);
        guarded = document.getElementById('lightbox').hidden;
        await sleep(450);
        firstCard.click();
        await sleep(600);
        reopenedAfterGuard = !document.getElementById('lightbox').hidden;
        document.getElementById('backBtn').click();
        await sleep(300);
      } else {
        document.getElementById('backBtn').click();
        await sleep(300);
      }
      guard = { target: blankTarget, blankGone, guarded, reopenedAfterGuard };
    }
    try { document.getElementById('zoomFitBtn').click(); } catch {}
    await sleep(100);
    const sr = stage.getBoundingClientRect();
    tap(stage, sr.left + 10, sr.top + 10);
    await sleep(250);
    const blankClosed = document.getElementById('lightbox').hidden;
    return { initial, afterWheel, afterBtnIn, afterBtnOut, afterDblFit, afterDblZoom, afterPlus, afterMinus, afterActual, beforeNext, afterNext, imageTapKeptOpen, panelTapKeptOpen, guard, blankClosed };
  })()`);

  // 2. 单张移到回收站：保持灯箱并跳到下一张；回收站单张恢复：连续浏览并在空列表时关闭
  results.sequence = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const norm = (el) => (el?.textContent || '').replace(/\\s+/g, '');
    const total = async () => (await (await fetch('/infinite_image_browsing/api/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: 1, offset: 0 }),
    })).json()).total;
    const waitFor = async (fn, ms = 7000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch {} await sleep(150); }
      return false;
    };
    const scaleOf = () => {
      const t = document.getElementById('lbImg').style.transform || '';
      const m = t.match(/scale\\(([0-9.]+)\\)/);
      return m ? Number(m[1]) : 1;
    };
    const confirm = async (label) => {
      await sleep(140);
      const title = norm(document.getElementById('confirmTitle'));
      const open = !document.getElementById('confirmDialog').hidden;
      document.getElementById('confirmOkBtn').click();
      return { title, open };
    };
    if (!document.getElementById('lightbox').hidden) { document.getElementById('backBtn').click(); await sleep(200); }
    document.querySelector('#grid [data-fullpath]').click();
    await sleep(800);
    const first = norm(document.getElementById('lbTitle'));
    // 当前在第一张（fixture_219）；先放大，验证跳转后缩放复位
    document.getElementById('zoomInBtn').click();
    await sleep(80);
    const zoomBeforeDelete = scaleOf();
    document.getElementById('toRecycleBtn').click();
    const c1 = await confirm();
    const moved1 = await waitFor(async () => (await total()) === 219 && norm(document.getElementById('lbTitle')) !== first);
    await sleep(400);
    const after1 = {
      moved: moved1, open: !document.getElementById('lightbox').hidden, title: norm(document.getElementById('lbTitle')),
      scale: scaleOf(), label: norm(document.getElementById('lbZoomLabel')), recycleCount: norm(document.getElementById('recycleCount')),
      stat: norm(document.getElementById('stat')), toast: norm(document.getElementById('toast')),
    };
    document.getElementById('toRecycleBtn').click();
    const c2 = await confirm();
    const moved2 = await waitFor(async () => (await total()) === 218 && norm(document.getElementById('lbTitle')) !== after1.title);
    await sleep(400);
    const after2 = {
      moved: moved2, open: !document.getElementById('lightbox').hidden, title: norm(document.getElementById('lbTitle')),
      recycleCount: norm(document.getElementById('recycleCount')), stat: norm(document.getElementById('stat')),
    };
    // 关闭灯箱，进入回收站；单张恢复应保持灯箱并显示下一张回收站图片，最后一张恢复后列表为空才关闭
    document.getElementById('backBtn').click();
    await sleep(200);
    document.querySelector('#sideNav [data-view="recycle"]').click();
    await sleep(800);
    const recycleCards = document.querySelectorAll('#grid [data-fullpath]').length;
    document.querySelector('#grid [data-fullpath]').click();
    await sleep(700);
    const recycleFirstTitle = norm(document.getElementById('lbTitle'));
    const recycleOpen1 = !document.getElementById('lightbox').hidden;
    document.getElementById('restoreBtn').click();
    const c3 = await confirm();
    const restored1 = await waitFor(async () => (await total()) === 219 && norm(document.getElementById('lbTitle')) !== recycleFirstTitle && !document.getElementById('lightbox').hidden);
    await sleep(500);
    const afterRestore1 = {
      restored: restored1, open: !document.getElementById('lightbox').hidden, title: norm(document.getElementById('lbTitle')),
      recycleCount: norm(document.getElementById('recycleCount')),
    };
    document.getElementById('restoreBtn').click();
    const c4 = await confirm();
    const restored2 = await waitFor(async () => (await total()) === 220);
    await sleep(500);
    const afterRestore2 = { restored: restored2, open: !document.getElementById('lightbox').hidden, hidden: document.getElementById('lightbox').hidden, recycleCount: norm(document.getElementById('recycleCount')) };
    document.querySelector('#sideNav [data-view="album"]').click();
    await sleep(800);
    return {
      first, zoomBeforeDelete, c1, after1, c2, after2,
      recycleCards, recycleOpen1, recycleFirstTitle, c3, afterRestore1, c4, afterRestore2,
      albumCards: document.querySelectorAll('#grid [data-fullpath]').length, total: await total(),
    };
  })()`);
// 3. 灯箱收藏：卡片 ♥ 角标即时同步，且收藏状态写入后端（测完恢复原状态）
  results.favorite = await evalJs(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const waitFor = async (fn, ms = 6000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch {} await sleep(120); }
      return false;
    };
    if (!document.getElementById('lightbox').hidden) { document.getElementById('backBtn').click(); await sleep(200); }
    const card = document.querySelector('#grid [data-fullpath]');
    const path = card.dataset.fullpath;
    const apiFavorite = async () => {
      const data = await (await fetch('/infinite_image_browsing/api/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: 20, offset: 0 }),
      })).json();
      const hit = (data.files || []).find((f) => f.fullpath === path);
      return hit ? Boolean(hit.favorite) : null;
    };
    card.click();
    await sleep(700);
    const favBtn = document.getElementById('favImageBtn');
    const badge = () => Boolean(card.querySelector('.card-badge.fav'));
    const initialApi = await apiFavorite();
    await waitFor(() => favBtn.getAttribute('aria-pressed') === String(initialApi) && badge() === initialApi, 4000);
    const initialActive = favBtn.getAttribute('aria-pressed') === 'true';
    const initialBadge = badge();
    const nextActive = !initialActive;
    favBtn.click();
    const toggled = await waitFor(() => favBtn.getAttribute('aria-pressed') === String(nextActive));
    await sleep(200);
    const badgeAfterToggle = badge();
    const apiAfterToggle = await apiFavorite();
    document.getElementById('backBtn').click();
    await sleep(200);
    const badgeAfterClose = badge();
    card.click();
    await sleep(600);
    favBtn.click();
    const restored = await waitFor(() => favBtn.getAttribute('aria-pressed') === String(initialActive));
    await sleep(200);
    const badgeRestored = badge();
    const apiRestored = await apiFavorite();
    document.getElementById('backBtn').click();
    await sleep(200);
    return {
      initialActive, initialBadge, nextActive, toggled, badgeAfterToggle, apiAfterToggle,
      badgeAfterClose, restored, badgeRestored, apiRestored,
      badgeMatchesInitial: initialBadge === initialActive,
      badgeMatchedAfterToggle: badgeAfterToggle === nextActive,
      badgeMatchedAfterClose: badgeAfterClose === nextActive,
      apiMatchedAfterToggle: apiAfterToggle === nextActive,
      badgeMatchedRestored: badgeRestored === initialActive,
      apiMatchedRestored: apiRestored === initialActive,
    };
  })()`);
} catch (error) {
  console.error('TEST ERROR:', error.message);
  results.error = error.message;
}

console.log(JSON.stringify({ results, jsErrors }, null, 2));
ws.close();
const z = results.zoom || {};
const s = results.sequence || {};
const f = results.favorite || {};
const fOk = f.initialBadge !== undefined && f.toggled && f.restored
  && f.badgeMatchesInitial && f.badgeMatchedAfterToggle && f.badgeMatchedAfterClose
  && f.apiMatchedAfterToggle && f.badgeMatchedRestored && f.apiMatchedRestored;
const zOk = z.initial?.open && z.initial.stage && z.initial.bar && z.initial.label === '100%' && z.initial.scale === 1
  && z.initial.outDisabled && z.initial.fitDisabled && z.initial.actualDisabled
  && !z.initial.hasCloseBtn && z.initial.navInStage && z.initial.navAligned && z.initial.zoomBarOutside
  && z.initial.dockLayout?.visible && z.initial.dockLayout.groupedInDom && z.initial.dockLayout.backInTopbar && z.blankClosed === true
  && z.afterWheel?.scale > 1.4 && z.afterWheel.label !== '100%' && !z.afterWheel.outDisabled && !z.afterWheel.fitDisabled
  && z.afterBtnIn?.scale > z.afterWheel.scale && z.afterBtnOut?.scale < z.afterBtnIn.scale
  && z.afterDblFit?.scale === 1 && z.afterDblFit.label === '100%' && z.afterDblFit.fitDisabled
  && z.afterDblZoom?.scale > 2 && z.afterPlus?.scale > z.afterDblZoom.scale && z.afterMinus?.scale < z.afterPlus.scale
  && z.afterActual?.scale === 1 && z.afterActual.label === '100%' && z.afterActual.transform === ''
  && z.beforeNext?.scale > 1 && z.afterNext?.title === 'huixia_fixture_218.png' && z.afterNext.scale === 1 && z.afterNext.label === '100%' && z.afterNext.transform === ''
  && z.imageTapKeptOpen === true && z.panelTapKeptOpen === true
  && z.guard?.blankGone === true && z.guard?.guarded === true && z.guard?.reopenedAfterGuard === true;
const sOk = s.first === 'huixia_fixture_219.png' && s.zoomBeforeDelete > 1
  && s.c1?.open && s.c1.title === '移到回收站'
  && s.after1?.moved && s.after1.open && s.after1.title === 'huixia_fixture_218.png' && s.after1.scale === 1 && s.after1.label === '100%'
  && s.after1.recycleCount === '1' && s.after1.toast.includes('已移到回收站') && s.after1.stat.includes('共219张')
  && s.c2?.open && s.c2.title === '移到回收站'
  && s.after2?.moved && s.after2.open && s.after2.title === 'huixia_fixture_217.png' && s.after2.recycleCount === '2'
  && s.recycleCards === 2 && s.recycleOpen1 && s.c3?.open && s.c3.title === '恢复原位置'
  && s.afterRestore1?.restored && s.afterRestore1.open && s.c4?.open && s.c4.title === '恢复原位置'
  && s.afterRestore2?.restored && s.afterRestore2.hidden && s.afterRestore2.recycleCount === '0'
  && s.albumCards > 0 && s.total === 220;
if (!results.error && zOk && sOk && fOk && jsErrors.length === 0) {
  console.log('UI LIGHTBOX TEST PASS');
  process.exit(0);
}
console.error('UI LIGHTBOX TEST FAILED', { zOk, sOk, fOk });
process.exit(1);