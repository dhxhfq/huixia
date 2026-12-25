import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetUi } from './ui_reset.mjs';

const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'huixia_compare_ui-'));
fs.mkdirSync(TEMP_DIR, { recursive: true });

function readPngChunks(filePath) {
  const buf = fs.readFileSync(filePath);
  const types = [];
  const idats = [];
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    types.push(type);
    if (type === 'IDAT') idats.push(buf.subarray(pos, pos + 12 + len));
    pos += 12 + len;
  }
  return { types, idatHex: Buffer.concat(idats).toString('hex') };
}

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

try {
  // 1. 节点详情弹窗
  results.nodesModal = await evalJs(`(async () => {
    document.querySelector('#sideNav [data-view="album"]').click();
    await new Promise(r => setTimeout(r, 700));
    document.querySelector('#grid [data-fullpath]').click();
    await new Promise(r => setTimeout(r, 800));
    document.getElementById('viewWorkflowNodesBtn').click();
    await new Promise(r => setTimeout(r, 700));
    const open = !document.getElementById('shortcutsModal').hidden;
    const rows = document.querySelectorAll('#shortcutsBody .diff-table tbody tr').length;
    document.getElementById('shortcutsCloseBtn').click();
    return { open, rows };
  })()`);

  // 2. 存工作流 .json 到测试目录（表单真实填写）
  results.exportWf = await evalJs(`(async () => {
    document.getElementById('exportWorkflowBtn').click();
    await new Promise(r => setTimeout(r, 400));
    const inputs = document.querySelectorAll('#formModalBody input');
    inputs[0].value = 'ui_test_wf';
    inputs[1].value = ${JSON.stringify(TEMP_DIR)};
    document.getElementById('formModalOk').click();
    await new Promise(r => setTimeout(r, 1200));
    const modalOpen = !document.getElementById('shortcutsModal').hidden;
    const savedPath = document.querySelector('#shortcutsBody .workflow-pre')?.textContent || '';
    const msg = document.querySelector('#shortcutsBody')?.innerText || '';
    document.getElementById('shortcutsCloseBtn').click();
    return { modalOpen, savedPath, msg: msg.slice(0, 120) };
  })()`);
  results.exportWf.fileExistsOnDisk = fs.existsSync(results.exportWf.savedPath);
  if (results.exportWf.fileExistsOnDisk) JSON.parse(fs.readFileSync(results.exportWf.savedPath, 'utf-8'));

  // 3. 干净导出单张副本并验证
  results.cleanExport = await evalJs(`(async () => {
    const src = document.getElementById('imagePath')?.textContent || '';
    document.getElementById('cleanExportBtn').click();
    await new Promise(r => setTimeout(r, 400));
    const inputs = document.querySelectorAll('#formModalBody input');
    inputs[0].value = ${JSON.stringify(TEMP_DIR + '/clean')};
    document.getElementById('formModalOk').click();
    await new Promise(r => setTimeout(r, 1500));
    const text = document.querySelector('#shortcutsBody')?.innerText || '';
    const exportedPath = document.querySelector('#shortcutsBody .workflow-pre')?.textContent || '';
    document.getElementById('shortcutsCloseBtn').click();
    document.getElementById('lightbox').click();
    return { text: text.slice(0, 120), exportedPath };
  })()`);
  if (results.cleanExport.exportedPath && fs.existsSync(results.cleanExport.exportedPath)) {
    // 从 UI 当前第一张卡片找原路径
    const srcPath = await evalJs(`document.querySelector('#grid [data-fullpath]')?.dataset.fullpath || ''`);
    const sC = readPngChunks(srcPath), dC = readPngChunks(results.cleanExport.exportedPath);
    results.cleanExport.verified = {
      idatSame: sC.idatHex === dC.idatHex,
      hasTextInClean: dC.types.some(t => ['tEXt', 'iTXt', 'zTXt', 'eXIf'].includes(t)),
      cleanSmaller: fs.statSync(results.cleanExport.exportedPath).size < fs.statSync(srcPath).size,
    };
  }

  // 4. 找同管线图筛选与取消芯片
  results.findSimilar = await evalJs(`(async () => {
    document.querySelector('#grid [data-fullpath]').click();
    await new Promise(r => setTimeout(r, 800));
    document.getElementById('findSimilarClusterBtn').click();
    await new Promise(r => setTimeout(r, 1200));
    const chips = Array.from(document.querySelectorAll('#activeChips .filter-chip')).map(b => b.textContent);
    const stat = document.getElementById('stat').textContent;
    const filteredCards = document.querySelectorAll('#grid [data-fullpath]').length;
    const chipEl = document.querySelector('#activeChips .filter-chip');
    if (chipEl) chipEl.click();
    await new Promise(r => setTimeout(r, 1000));
    return { chips, stat, filteredCards, restoredStat: document.getElementById('stat').textContent, lightboxClosed: document.getElementById('lightbox').hidden };
  })()`);

  // 5. 管线分组网格
  results.archGroup = await evalJs(`(async () => {
    const sel = document.getElementById('groupBySelect');
    sel.value = 'arch'; sel.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 1800));
    const headings = document.querySelectorAll('#grid .lora-group-heading').length;
    const hasOnlyBtn = Array.from(document.querySelectorAll('#grid .lora-group-heading button')).some(b => b.textContent === '只看这组');
    sel.value = ''; sel.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 1000));
    return { headings, hasOnlyBtn };
  })()`);

  // 6. Ctrl 选 2 张打开对比弹层，验证参数差异表与同步缩放
  results.compare = await evalJs(`(async () => {
    const cards = document.querySelectorAll('#grid [data-fullpath]');
    cards[0].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    cards[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    await new Promise(r => setTimeout(r, 400));
    const btn = document.getElementById('batchCompareBtn');
    const enabled = btn && !btn.disabled;
    btn.click();
    await new Promise(r => setTimeout(r, 1800));
    const modalOpen = !document.getElementById('compareModal').hidden;
    const panes = document.querySelectorAll('#compareModalBox .compare-pane').length;
    const rows = document.querySelectorAll('#compareDiffBody tr').length;
    const changedRows = document.querySelectorAll('#compareDiffBody tr.changed').length;
    const wrap = document.querySelector('#compareModalBox .diff-table-wrap');
    return { enabled, modalOpen, panes, rows, changedRows, changedCountAttr: wrap?.dataset.changedCount };
  })()`);
  await send('Page.bringToFront');
  const shot = await Promise.race([
    send('Page.captureScreenshot', { format: 'png', fromSurface: true }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('shot timeout')), 15000)),
  ]);
  fs.writeFileSync(path.join(TEMP_DIR, 'compare.png'), Buffer.from(shot.data, 'base64'));

  results.compareClosed = await evalJs(`(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    const closed = document.getElementById('compareModal').hidden;
    document.getElementById('batchBackBtn')?.click();
    return { closed };
  })()`);
} catch (e) {
  results.error = e.message;
} finally {
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  results.tempDirCleaned = !fs.existsSync(TEMP_DIR);
}

console.log(JSON.stringify({ results, jsErrors }, null, 2));
ws.close();
const v = results.cleanExport?.verified;
const bad = jsErrors.length || results.error || !results.exportWf?.fileExistsOnDisk
  || !v || !v.idatSame || v.hasTextInClean || !v.cleanSmaller
  || results.compare?.modalOpen !== true || !(results.compare?.rows > 0);
process.exit(bad ? 1 : 0);
