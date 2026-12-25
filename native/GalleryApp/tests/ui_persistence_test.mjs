// 本轮优化 UI 回归：自动同步不截断已加载分页 + 主题偏好落库（服务端持久化）
// 用法：node tests/ui_persistence_test.mjs（需先以 --remote-debugging-port=9333 启动绘匣）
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
    const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)); } }, 30000);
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

// 1. 点「加载更多」把全部图片加载出来，等待 16.5 秒自动同步后列表不应被打回第一页
const pagination = await evalJs(`(async () => {
  document.querySelector('#sideNav [data-view="album"]').click();
  await new Promise(r => setTimeout(r, 1000));
  const before = document.querySelectorAll('#grid [data-fullpath]').length;
  const more = document.getElementById('loadMoreBtn');
  for (let i = 0; i < 4 && more && !more.hidden; i++) {
    more.click();
    await new Promise(r => setTimeout(r, 800));
  }
  const afterMore = document.querySelectorAll('#grid [data-fullpath]').length;
  const statAfterMore = document.getElementById('stat').textContent;
  await new Promise(r => setTimeout(r, 16500));
  const afterSync = document.querySelectorAll('#grid [data-fullpath]').length;
  const statAfterSync = document.getElementById('stat').textContent;
  return { before, afterMore, afterSync, statAfterMore, statAfterSync };
})()`);

// 2. 主题切换 -> 服务端 /api/prefs 落库 -> 再切回原主题
const theme = await evalJs(`(async () => {
  const read = async () => (await (await fetch('/infinite_image_browsing/api/prefs')).json()).theme;
  const before = await read();
  document.getElementById('themeToggleBtn').click();
  await new Promise(r => setTimeout(r, 600));
  const mid = await read();
  document.getElementById('themeToggleBtn').click();
  await new Promise(r => setTimeout(r, 600));
  const back = await read();
  return { before, mid, back };
})()`);

console.log(JSON.stringify({ pagination, theme, jsErrors }, null, 2));
ws.close();
const ok = pagination.afterMore === pagination.afterSync
  && pagination.afterMore >= 200
  && pagination.before >= 100
  && theme.mid !== theme.before
  && theme.back === theme.before
  && jsErrors.length === 0;
if (!ok) { console.error('UI PERSISTENCE TEST FAILED'); process.exit(1); }
console.log('UI PERSISTENCE TEST PASS');
process.exit(0);