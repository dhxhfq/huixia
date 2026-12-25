import { resetUi } from './ui_reset.mjs';
// 原生 WebView2 界面冒烟测试：node tests/ui_smoke.mjs（需先以 --remote-debugging-port=9333 启动应用）
const list = await (await fetch(`http://127.0.0.1:${process.env.HUIXIA_DEBUG_PORT || 9333}/json/list`)).json();
const page = list.find(t => t.type === 'page' && (t.url || '').includes('gallery'));
if (!page) { console.error('NO_PAGE_TARGET', JSON.stringify(list)); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
const jsErrors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data.toString());
  if (msg.method === 'Runtime.exceptionThrown') jsErrors.push(JSON.stringify(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text));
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
    const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)); } }, 20000);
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

const res = await evalJs(`(async () => {
  const jsFiles = ['state.js', 'batch.js', 'lightbox.js', 'filters.js', 'api.js', 'view.js', 'metadata.js', 'app.js'];
  const statuses = {};
  for (const f of jsFiles) {
    const r = await fetch('./js/' + f);
    statuses[f] = r.status;
  }
  const cards = document.querySelectorAll('[data-fullpath]').length;
  document.getElementById('batchBtn').click();
  await new Promise(r => setTimeout(r, 150));
  document.getElementById('selectAllBtn').click();
  await new Promise(r => setTimeout(r, 150));
  const selected = document.querySelectorAll('[data-fullpath].is-selected').length;
  document.getElementById('clearSelectionBtn').click();
  document.getElementById('batchBtn').click();
  await new Promise(r => setTimeout(r, 150));
  document.querySelector('[data-fullpath]').click();
  await new Promise(r => setTimeout(r, 700));
  const lbOpen = !document.getElementById('lightbox').hidden;
  const lbTitle = document.getElementById('lbTitle').textContent;
  document.getElementById('lightbox').click();
  return { statuses, cards, selected, lbOpen, lbTitle, err: document.getElementById('err')?.textContent || '' };
})()`);

console.log('SMOKE RESULT:', JSON.stringify(res, null, 2));
console.log('JS EXCEPTIONS:', JSON.stringify(jsErrors));
ws.close();
if (res.cards < 100 || res.cards > 200 || res.selected !== res.cards || !res.lbOpen || res.err || jsErrors.length || Object.values(res.statuses).some(s => s !== 200)) {
  process.exit(1);
}
console.log('STEP1 PARITY UI PASS');
process.exit(0);
