import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetUi } from './ui_reset.mjs';
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'huixia_recipe_ui-'));
const list = await (await fetch(`http://127.0.0.1:${process.env.HUIXIA_DEBUG_PORT || 9333}/json/list`)).json();
const page = list.find(t => t.type === 'page' && (t.url || '').includes('gallery'));
if (!page) { console.error('NO PAGE TARGET'); process.exit(1); }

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
  // 1. 灯箱存为配方（走真实 UI 表单）
  results.saveFromImage = await evalJs(`(async () => {
    const before = await (await fetch('/infinite_image_browsing/api/recipes?limit=50')).json();
    document.querySelector('#sideNav [data-view="album"]').click();
    await new Promise(r => setTimeout(r, 600));
    document.querySelector('#grid [data-fullpath]').click();
    await new Promise(r => setTimeout(r, 700));
    document.getElementById('saveRecipeBtn').click();
    await new Promise(r => setTimeout(r, 700));
    const modalOpen = !document.getElementById('formModal').hidden;
    const titleInput = document.querySelector('#formModalBody input, #formModal input');
    const testTitle = 'UI测试配方_' + Date.now();
    if (titleInput) { titleInput.value = testTitle; titleInput.dispatchEvent(new Event('input')); }
    document.getElementById('formModalOk').click();
    await new Promise(r => setTimeout(r, 800));
    document.getElementById('closeBtn').click();
    const after = await (await fetch('/infinite_image_browsing/api/recipes?limit=50')).json();
    return { beforeTotal: before.total, modalOpen, afterTotal: after.total, hasTestTitle: (after.recipes || []).some(r => r.title === testTitle) };
  })()`);

  // 2. 进入配方库查看卡片
  results.recipesTab = await evalJs(`(async () => {
    document.querySelector('#sideNav [data-view="recipes"]').click();
    await new Promise(r => setTimeout(r, 1000));
    return {
      cards: document.querySelectorAll('#recipesView .module-card').length,
      tabsCount: document.querySelectorAll('#recipesView .snippet-cat-tabs .button').length,
      title: document.querySelector('#recipesView .module-card-title')?.textContent || '',
    };
  })()`);

  // 3. 切到提示词片段拼接，插入片段，验证标签栏仍在，再切回配方库
  results.snippetsTab = await evalJs(`(async () => {
    const tabs = Array.from(document.querySelectorAll('#recipesView .snippet-cat-tabs .button'));
    if (tabs.length < 2) return { failed: 'no tabs before switch', count: tabs.length };
    tabs[1].click();
    await new Promise(r => setTimeout(r, 900));
    const tabsAfterSwitch = document.querySelectorAll('#recipesView .snippet-cat-tabs .button').length;
    const snippetBtns = Array.from(document.querySelectorAll('#recipesView button')).filter(b => b.textContent.includes('插入'));
    const insertCount = snippetBtns.length;
    if (snippetBtns[0]) snippetBtns[0].click();
    await new Promise(r => setTimeout(r, 200));
    const composerVal = document.querySelector('#recipesView textarea')?.value || '';
    // 截图保留片段拼接布局
    window.__recipeShotReady = true;
    return { tabsAfterSwitch, insertCount, composerLen: composerVal.length, composerSample: composerVal.slice(0, 60) };
  })()`);
  await send('Page.bringToFront');
  const shot1 = await Promise.race([
    send('Page.captureScreenshot', { format: 'png', fromSurface: true }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('shot1 timeout')), 15000)),
  ]);
  fs.writeFileSync(path.join(TMP_DIR, 'recipes_snippets.png'), Buffer.from(shot1.data, 'base64'));

  // 3b. 新建片段后标签栏不消失，且测试片段随后删除
  results.addSnippet = await evalJs(`(async () => {
    const tabsBefore = document.querySelectorAll('#recipesView .snippet-cat-tabs .button').length;
    const addBtn = Array.from(document.querySelectorAll('#recipesView button')).find(b => b.textContent === '＋新建片段');
    addBtn.click();
    await new Promise(r => setTimeout(r, 300));
    const inputs = document.querySelectorAll('#formModalBody input, #formModalBody textarea');
    const tag = 'UITEST_' + Date.now();
    inputs[0].value = '测试分类'; inputs[1].value = tag; inputs[2].value = 'ui_test_snippet_content';
    document.getElementById('formModalOk').click();
    await new Promise(r => setTimeout(r, 900));
    const tabsAfter = document.querySelectorAll('#recipesView .snippet-cat-tabs .button').length;
    // 找到刚新增的片段卡片并删除
    const cards = Array.from(document.querySelectorAll('#recipesView .module-card'));
    const targetCard = cards.find(c => c.textContent.includes(tag));
    const found = Boolean(targetCard);
    const delBtn = targetCard ? Array.from(targetCard.querySelectorAll('button')).find(b => b.textContent === '删除') : null;
    if (delBtn) delBtn.click();
    await new Promise(r => setTimeout(r, 500));
    const stillThere = Array.from(document.querySelectorAll('#recipesView .module-card')).some(c => c.textContent.includes(tag));
    return { tabsBefore, tabsAfter, found, deletedCleanly: !stillThere };
  })()`);

  results.backToRecipes = await evalJs(`(async () => {
    const tabs = Array.from(document.querySelectorAll('#recipesView .snippet-cat-tabs .button'));
    if (!tabs[0]) return { failed: 'tab[0] missing after snippet render' };
    tabs[0].click();
    await new Promise(r => setTimeout(r, 1000));
    return {
      tabsCount: tabs.length,
      cards: document.querySelectorAll('#recipesView .module-card').length,
    };
  })()`);
  await send('Page.bringToFront');
  const shot2 = await Promise.race([
    send('Page.captureScreenshot', { format: 'png', fromSurface: true }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('shot2 timeout')), 15000)),
  ]);
  fs.writeFileSync(path.join(TMP_DIR, 'recipes_cards.png'), Buffer.from(shot2.data, 'base64'));

  // 4. 通过 UI 删除测试配方，确认二次确认弹层工作，最终恢复 0 条
  results.cleanup = await evalJs(`(async () => {
    const delBtns = Array.from(document.querySelectorAll('#recipesView .module-card button')).filter(b => b.textContent === '删除');
    if (!delBtns.length) return { failed: 'no delete btn' };
    delBtns[0].click();
    await new Promise(r => setTimeout(r, 300));
    const confirmShown = !document.getElementById('confirmDialog').hidden;
    document.getElementById('confirmOkBtn').click();
    await new Promise(r => setTimeout(r, 900));
    const after = await (await fetch('/infinite_image_browsing/api/recipes?limit=50')).json();
    return { confirmShown, afterTotal: after.total };
  })()`);
} catch (e) {
  results.error = e.message;
} finally {
  // 兜底清理：若中途失败仍有测试配方残留则直接走 API 清掉
  await evalJs(`(async () => {
    const r = await (await fetch('/infinite_image_browsing/api/recipes?limit=100')).json();
    for (const item of (r.recipes || [])) {
      if (item.title.startsWith('UI测试配方_')) {
        await fetch('/infinite_image_browsing/api/recipes/delete', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ id: item.id }) });
      }
    }
  })()`).catch(() => {});
  results.finalTotal = await evalJs(`(async () => (await (await fetch('/infinite_image_browsing/api/recipes?limit=10')).json()).total)()`);
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
}

console.log(JSON.stringify({ results, jsErrors }, null, 2));
ws.close();
const bad = jsErrors.length || results.finalTotal !== 0 || results.error
  || results.addSnippet?.tabsAfter !== 2 || results.addSnippet?.found !== true || results.addSnippet?.deletedCleanly !== true;
process.exit(bad ? 1 : 0);
