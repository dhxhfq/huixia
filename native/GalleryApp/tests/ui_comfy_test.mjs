import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetUi } from './ui_reset.mjs';
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'huixia_comfy_ui-'));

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
  // 1. 灯箱点击「复刻/变体出图」打开预检面板（找第一张有 prompt 的卡）
  results.openDialog = await evalJs(`(async () => {
    document.querySelector('#sideNav [data-view="album"]').click();
    await new Promise(r => setTimeout(r, 700));
    const cards = Array.from(document.querySelectorAll('#grid [data-fullpath]'));
    // 找已知带 ComfyUI 工作流的图片
    let targetIdx = 0;
    for (let i = 0; i < Math.min(cards.length, 30); i++) {
      const p = cards[i].dataset.fullpath;
      const wf = await (await fetch('/infinite_image_browsing/api/workflow?path=' + encodeURIComponent(p))).json();
      if (wf.has_prompt) { targetIdx = i; break; }
    }
    cards[targetIdx].click();
    await new Promise(r => setTimeout(r, 800));
    document.getElementById('remixBtn').click();
    // 等待预检完成（提交按钮文案变化或最多等 12 秒）
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 300));
      const btns = Array.from(document.querySelectorAll('#shortcutsBody button'));
      const sub = btns.find(b => b.textContent.includes('确认发送到 ComfyUI') || b.textContent.includes('预检未通过，不可发送'));
      if (sub) break;
    }
    const modal = document.getElementById('shortcutsModal');
    const pos = modal.querySelector('textarea')?.value || '';
    const badges = Array.from(modal.querySelectorAll('.badge')).map(b => b.textContent);
    const subBtn = Array.from(modal.querySelectorAll('button')).find(b => b.textContent.includes('确认发送到 ComfyUI') || b.textContent.includes('预检未通过，不可发送'));
    return {
      open: !modal.hidden, wide: modal.querySelector('.modal-box')?.classList.contains('wide-modal'),
      positiveLen: pos.length, badges, submitDisabled: subBtn?.disabled, submitText: subBtn?.textContent,
    };
  })()`);

  // 2. 填入不存在的主模型名 -> 重新预检 -> 必须变红并禁用发送按钮（绝不点发送）
  results.negativePreflight = await evalJs(`(async () => {
    const modal = document.getElementById('shortcutsModal');
    const labels = Array.from(modal.querySelectorAll('.comfy-form-grid .form-field'));
    const modelLabel = labels.find(l => l.textContent.includes('主模型文件名'));
    const modelInput = modelLabel?.querySelector('input');
    const originalModel = modelInput?.value || '';
    modelInput.value = '__ui_nonexistent_model_888__.gguf';
    const reBtn = Array.from(modal.querySelectorAll('button')).find(b => b.textContent === '重新预检参数');
    reBtn.click();
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 250));
      if (modal.querySelector('.badge.warn')) break;
    }
    const issues = Array.from(modal.querySelectorAll('ul li')).map(li => li.textContent);
    const subBtn = Array.from(modal.querySelectorAll('button')).find(b => b.textContent.includes('预检未通过') || b.textContent.includes('确认发送'));
    const blocked = { badge: modal.querySelector('.badge')?.textContent, issuesCount: issues.length, firstIssue: issues[0] || '', submitDisabled: subBtn?.disabled };

    // 恢复原模型名再预检 -> 应恢复通过
    modelInput.value = originalModel;
    reBtn.click();
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 250));
      if (modal.querySelector('.badge.ok')) break;
    }
    const restored = { badge: modal.querySelector('.badge')?.textContent, submitDisabled: subBtn.disabled };
    return { originalModel, blocked, restored };
  })()`);
  await send('Page.bringToFront');
  const shot = await Promise.race([
    send('Page.captureScreenshot', { format: 'png', fromSurface: true }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('shot timeout')), 15000)),
  ]);
  fs.writeFileSync(path.join(TMP_DIR, 'comfy_preflight.png'), Buffer.from(shot.data, 'base64'));

  results.closeDialog = await evalJs(`(() => { document.getElementById('shortcutsCloseBtn').click(); return document.getElementById('shortcutsModal').hidden; })()`);

  // 3. 设置页 ComfyUI 连接测试（只写回同一个默认地址）
  results.settingsComfy = await evalJs(`(async () => {
    document.getElementById('openSettingsBtn').click();
    await new Promise(r => setTimeout(r, 800));
    const host = document.getElementById('comfySettingsHost');
    const input = host?.querySelector('input');
    const btn = Array.from(host?.querySelectorAll('button') || []).find(b => b.textContent.includes('保存并测试连接'));
    btn?.click();
    await new Promise(r => setTimeout(r, 1500));
    const text = host?.innerText || '';
    document.getElementById('shortcutsCloseBtn').click();
    if (!document.getElementById('lightbox').hidden) document.getElementById('lightbox').click();
    return { hasHost: Boolean(host), originValue: input?.value, connectedOk: text.includes('连接成功'), textSnippet: text.slice(0, 160) };
  })()`);
} catch (e) {
  results.error = e.message;
} finally {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
}

console.log(JSON.stringify({ results, jsErrors }, null, 2));
ws.close();
process.exit(jsErrors.length || results.error ? 1 : 0);
