import { resetUi } from './ui_reset.mjs';
const list = await (await fetch(`http://127.0.0.1:${process.env.HUIXIA_DEBUG_PORT || 9333}/json/list`)).json();
const page = list.find(t => t.type === 'page' && (t.url || '').includes('gallery'));
if (!page) { console.error('NO PAGE TARGET', JSON.stringify(list)); process.exit(1); }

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

// 初始与筛选面板
results.init = await evalJs(`({
  cards: document.querySelectorAll('#grid [data-fullpath]').length,
  stat: document.getElementById('stat').textContent,
  folderNodes: document.querySelectorAll('#folderTree .tree-node').length,
  err: document.getElementById('err').textContent,
})`);

// 标签添加芯片 -> 过滤 -> 移除芯片
results.tagChip = await evalJs(`(async () => {
  document.getElementById('filterToggleBtn').click();
  const tt = document.getElementById('tagType');
  tt.value = 'lora'; tt.dispatchEvent(new Event('change'));
  const tv = document.getElementById('tagValue');
  tv.value = tv.options[1].value;
  document.getElementById('addTagFilterBtn').click();
  await new Promise(r => setTimeout(r, 800));
  const afterAdd = { chips: document.querySelectorAll('#activeChips .filter-chip').length, stat: document.getElementById('stat').textContent, cards: document.querySelectorAll('#grid [data-fullpath]').length };
  document.querySelector('#activeChips .filter-chip')?.click();
  await new Promise(r => setTimeout(r, 700));
  return { afterAdd, afterRemoveStat: document.getElementById('stat').textContent, afterRemoveChips: document.querySelectorAll('#activeChips .filter-chip').length };
})()`);

// 列表视图切换与返回网格
results.listView = await evalJs(`(async () => {
  document.getElementById('viewModeBtn').click();
  await new Promise(r => setTimeout(r, 600));
  const rows = document.querySelectorAll('.asset-table tbody tr').length;
  const listVisible = !document.getElementById('listWrap').hidden;
  document.getElementById('viewModeBtn').click();
  await new Promise(r => setTimeout(r, 600));
  const cardsBack = document.querySelectorAll('#grid [data-fullpath]').length;
  return { rows, listVisible, cardsBack };
})()`);

// 文件夹树选择子文件夹（验证之前修的子目录搜索在新系统仍有效）
results.folderFilter = await evalJs(`(async () => {
  const labels = Array.from(document.querySelectorAll('#folderTree .tree-label'));
  const sub = labels.find(el => el.textContent === 'CommonStyle') || labels.find(el => el.parentElement.nextElementSibling || labels.indexOf(el) > 3);
  if (!sub) return { skipped: true };
  const title = sub.textContent;
  sub.click();
  await new Promise(r => setTimeout(r, 900));
  const chips = document.querySelectorAll('#activeChips .filter-chip').length;
  const stat = document.getElementById('stat').textContent;
  // 返回全部图片清空目录筛选
  document.querySelector('#sideNav [data-view="album"]').click();
  await new Promise(r => setTimeout(r, 800));
  return { picked: title, chipsWhenFolderActive: chips, stat, backToAllStat: document.getElementById('stat').textContent };
})()`);

// 打开灯箱 -> 检查评分/状态/备注/标签 UI -> 键盘 1 设置状态再 0 清除（测试第一张图原状态先记录）
results.assetMeta = await evalJs(`(async () => {
  const card = document.querySelector('#grid [data-fullpath]');
  card.click();
  await new Promise(r => setTimeout(r, 800));
  const beforeStatus = document.querySelector('.asset-inspector select')?.value;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true }));
  await new Promise(r => setTimeout(r, 500));
  const after3 = document.querySelector('.asset-inspector select')?.value;
  // 恢复原状态
  document.dispatchEvent(new KeyboardEvent('keydown', { key: String(beforeStatus ?? 0), bubbles: true }));
  await new Promise(r => setTimeout(r, 500));
  const restored = document.querySelector('.asset-inspector select')?.value;
  // F 收藏往返：等待按钮文案真正反转后再切回，避免异步竞态导致收藏状态残留
  const favBtn = document.getElementById('favImageBtn');
  const waitFav = async (want) => {
    for (let i = 0; i < 30; i++) {
      if (favBtn.textContent === want) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return false;
  };
  const favBefore = favBtn.textContent;
  const favAfter = favBefore === '♥ 已收藏' ? '♥ 收藏' : '♥ 已收藏';
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }));
  const favMid = (await waitFav(favAfter)) ? favBtn.textContent : favBtn.textContent;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }));
  const favBack = (await waitFav(favBefore)) ? favBtn.textContent : favBtn.textContent;
  document.getElementById('backBtn').click();
  return { beforeStatus, after3, restored, favBefore, favMid, favBack, favRestored: favBack === favBefore, starBtns: document.querySelectorAll('.star-btn').length };
})()`);

// 状态精简为 3 档：侧栏不再重复状态模块，图片区顶部只留一排彩色状态快捷筛选，每档带处理提示；单状态筛选时显示处理提示条
results.statusSimplify = await evalJs(`(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const items = [...document.querySelectorAll('#statusFilterChips .status-filter-chip')];
  const labels = items.map((el) => el.textContent.trim());
  const sideOld = document.querySelectorAll('.side-status-item, #sideStatusSection').length;
  const navStatus = document.querySelectorAll('#sideNav [data-view="status"]').length;
  items[3]?.click();
  await sleep(900);
  const bar = document.getElementById('statusHintBar');
  const hintShown = !!bar && !bar.hidden;
  const hint = hintShown ? document.getElementById('statusHintText').textContent : '';
  const pressed = items.map((el) => el.getAttribute('aria-pressed'));
  items[0]?.click();
  await sleep(700);
  return { count: items.length, labels, sideOld, navStatus, pressed, hintShown, hint, hiddenAfterClear: bar ? bar.hidden : null };
})()`);

// 收藏夹：残留状态筛选时点收藏夹也必须能看到收藏图片（清掉残留筛选），并带 ♥ 角标
results.favoriteView = await evalJs(`(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const card = document.querySelector('#grid [data-fullpath]');
  const favPath = card?.dataset.fullpath || '';
  const favApi = (op) => fetch('/infinite_image_browsing/api/favorites/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, paths: [favPath] }) });
  await favApi('add');
  document.querySelector('#statusFilterChips [data-status="2"]')?.click();
  await sleep(800);
  document.querySelector('#sideNav [data-view="favorite"]').click();
  await sleep(1000);
  const paths = [...document.querySelectorAll('#grid [data-fullpath]')].map((el) => el.dataset.fullpath);
  const hit = document.querySelector('#grid [data-fullpath]')?.querySelector('.card-badge.fav');
  const allActive = document.querySelector('#statusFilterChips [data-status="0"]')?.getAttribute('aria-pressed');
  const title = document.getElementById('viewTitle').textContent;
  await favApi('remove');
  document.querySelector('#sideNav [data-view="album"]').click();
  await sleep(800);
  return { favPath, favCount: paths.length, hasPath: paths.includes(favPath), hasHeart: Boolean(hit), allActive, title };
})()`);

// 回收站：一级导航不显示返回按钮；警示收进问号提示，搜索/排序/筛选等图库控件隐藏。
results.recycleLayout = await evalJs(`(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  document.querySelector('#sideNav [data-view="recycle"]').click();
  await sleep(800);
  const visible = (el) => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0);
  const topButtons = [...document.querySelectorAll('#topbar button')].filter(visible).map((el) => el.id || el.textContent.trim());
  const galleryCtrlVisible = [...document.querySelectorAll('.gallery-only-ctrl')].filter(visible).map((el) => el.id || el.className);
  const title = document.getElementById('viewTitle').textContent;
  const tipVisible = visible(document.getElementById('recycleTitleTip'));
  const oldBarExists = Boolean(document.getElementById('recycleBar'));
  const oldBackExists = Boolean(document.getElementById('backAlbumBtn'));
  document.querySelector('#sideNav [data-view="album"]').click();
  await sleep(700);
  return { title, topButtons, galleryCtrlVisible, tipVisible, oldBarExists, oldBackExists, backToTitle: document.getElementById('viewTitle').textContent };
})()`);

// 专注模式 Q 开关、快捷键面板 ? 打开关闭、Esc 逐级返回
results.modes = await evalJs(`(async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true }));
  await new Promise(r => setTimeout(r, 150));
  const focusOn = document.body.classList.contains('focus-mode');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true }));
  await new Promise(r => setTimeout(r, 150));
  const focusOff = !document.body.classList.contains('focus-mode');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }));
  await new Promise(r => setTimeout(r, 150));
  const helpOpen = !document.getElementById('shortcutsModal').hidden;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await new Promise(r => setTimeout(r, 150));
  return { focusOn, focusOff, helpOpen, helpClosedByEsc: document.getElementById('shortcutsModal').hidden };
})()`);

// 设置弹窗渲染（目录列表）
results.settings = await evalJs(`(async () => {
  document.getElementById('openSettingsBtn').click();
  await new Promise(r => setTimeout(r, 500));
  const open = !document.getElementById('shortcutsModal').hidden;
  const dirRows = document.querySelectorAll('#shortcutsBody .snippet-item').length;
  document.getElementById('shortcutsCloseBtn').click();
  return { open, dirRows };
})()`);

const ss = results.statusSimplify || {};
const statusBad = ss.count !== 4 || ss.sideOld !== 0 || ss.navStatus !== 0 || !ss.hintShown || !ss.hint || ss.hiddenAfterClear !== true;
if (statusBad) jsErrors.push('statusSimplify: ' + JSON.stringify(ss));
const fv = results.favoriteView || {};
if (!fv.hasPath || fv.favCount < 1 || !fv.hasHeart || fv.allActive !== 'true' || fv.title !== '收藏夹') jsErrors.push('favoriteView: ' + JSON.stringify(fv));
const rl = results.recycleLayout || {};
if (rl.title !== '回收站' || !Array.isArray(rl.topButtons) || rl.topButtons.length !== 0
  || !rl.tipVisible || rl.oldBarExists || rl.oldBackExists
  || !Array.isArray(rl.galleryCtrlVisible) || rl.galleryCtrlVisible.length !== 0 || rl.backToTitle !== '全部图片') {
  jsErrors.push('recycleLayout: ' + JSON.stringify(rl));
}
console.log(JSON.stringify({ results, jsErrors }, null, 2));
ws.close();
process.exit(jsErrors.length ? 1 : 0);
