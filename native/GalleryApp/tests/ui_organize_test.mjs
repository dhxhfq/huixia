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
    const ops = section.querySelector('.sticky-ops');
    const stickyOps = !!ops && getComputedStyle(ops).position === 'sticky'
      && !!ops.querySelector('.module-toolbar') && !!ops.querySelector('.snippet-cat-tabs')
      && ops.classList.contains('ops-inline') && !!ops.querySelector('.tab-seg');
    document.querySelector('#sideNav [data-view="album"]').click();
    await sleep(1000);
    return { visible, tabs, hasToolbar, hasScan, stickyOps };
  })()`);
  if (!results.duplicates?.visible || results.duplicates.tabs.length !== 3 || !results.duplicates.hasScan || !results.duplicates.stickyOps) throw new Error('duplicates view failed: ' + JSON.stringify(results.duplicates));

  // 2.0 重复与变体：保留模型 + 统一卡片（复选框不被全局 input 样式撑大、卡片等宽、按钮等宽等高）
  results.duplicatesCards = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#sideNav [data-view="duplicates"]').click();
    await sleep(1200);
    const section = document.getElementById('duplicatesView');
    [...section.querySelectorAll('.snippet-cat-tabs button')].find((b) => b.textContent.includes('近似重复'))?.click();
    let cards = [];
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      cards = [...section.querySelectorAll('.dup-card')];
      const scanning = (section.querySelector('#dupScanHint')?.textContent || '').length > 0;
      if (cards.length >= 2 && !scanning) break;
    }
    await sleep(600);
    cards = [...section.querySelectorAll('.dup-card')];
    const first = cards[0];
    const cb = first?.querySelector('.dup-card-check input');
    const box = cb?.getBoundingClientRect();
    const actions = [...(first?.querySelectorAll('.dup-card-actions .button') || [])].map((b) => {
      const r = b.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    const widths = cards.slice(0, 6).map((c) => Math.round(c.getBoundingClientRect().width));
    const heights = cards.slice(0, 6).map((c) => Math.round(c.getBoundingClientRect().height));
    const primary = section.querySelector('.dup-primary');
    const before = { text: primary?.textContent || '', disabled: !!primary?.disabled, keep: section.querySelectorAll('.dup-card.is-keep').length };
    first?.querySelector('.dup-card-actions .button')?.click();
    await sleep(300);
    const primaryAfter = section.querySelector('.dup-primary');
    const after = { text: primaryAfter?.textContent || '', disabled: !!primaryAfter?.disabled, keep: section.querySelectorAll('.dup-card.is-keep').length };
    const legacyItems = section.querySelectorAll('.dup-item').length;
    const hasStateTag = !!first?.querySelector('.dup-state-tag');
    document.querySelector('#sideNav [data-view="album"]').click();
    await sleep(800);
    return {
      cardCount: cards.length, legacyItems, hasStateTag,
      cbWidth: box ? Math.round(box.width) : 0, cbHeight: box ? Math.round(box.height) : 0,
      actions, before, after, widths, heights,
    };
  })()`);
  const dc = results.duplicatesCards;
  if (!dc || dc.cardCount < 2 || dc.legacyItems !== 0 || !dc.hasStateTag) throw new Error('duplicates cards failed: ' + JSON.stringify(dc));
  if (dc.cbWidth > 22 || dc.cbHeight > 22 || dc.cbWidth < 12) throw new Error('duplicates checkbox size wrong: ' + JSON.stringify(dc));
  if (new Set(dc.widths).size !== 1 || Math.max(...dc.heights) - Math.min(...dc.heights) > 2) throw new Error('duplicates cards not uniform: ' + JSON.stringify(dc));
  if (dc.actions.length !== 2 || dc.actions[0].w !== dc.actions[1].w || dc.actions[0].h !== dc.actions[1].h) throw new Error('duplicates card actions not equal: ' + JSON.stringify(dc.actions));
  if (dc.before.keep !== 0 || !dc.before.disabled || dc.before.text !== '先选一张保留') throw new Error('near default keep must be empty: ' + JSON.stringify(dc.before));
  if (dc.after.disabled || dc.after.keep !== 1 || !dc.after.text.startsWith('清理其余')) throw new Error('keep-one action failed: ' + JSON.stringify(dc.after));

  // 2.1 统一固定操作栏：相册工作流状态筛选条滚动时吸附在内容区顶部
  results.stickyGallery = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const content = document.getElementById('workspaceContent');
    const bar = document.getElementById('statusFilterBar');
    const pos = getComputedStyle(bar).position;
    const restDelta = Math.round(bar.getBoundingClientRect().top - content.getBoundingClientRect().top);
    const fullBleed = Math.abs(bar.getBoundingClientRect().left - content.getBoundingClientRect().left) <= 1
      && Math.abs(bar.getBoundingClientRect().width - content.clientWidth) <= 1;
    content.scrollTop = 600;
    content.dispatchEvent(new Event('scroll'));
    await sleep(80);
    const topDelta = Math.round(bar.getBoundingClientRect().top - content.getBoundingClientRect().top);
    const stuck = bar.classList.contains('is-stuck');
    const topRadius = getComputedStyle(bar).borderTopLeftRadius;
    const scrolled = content.scrollTop;
    content.scrollTop = 0;
    content.dispatchEvent(new Event('scroll'));
    await sleep(80);
    const unstuck = !bar.classList.contains('is-stuck');
    return { pos, topDelta, scrolled, restDelta, fullBleed, stuck, unstuck, topRadius };
  })()`);
  if (results.stickyGallery?.pos !== 'sticky' || results.stickyGallery.scrolled < 50
    || results.stickyGallery.topDelta < 0 || results.stickyGallery.topDelta > 2
    || results.stickyGallery.restDelta < 0 || results.stickyGallery.restDelta > 2
    || !results.stickyGallery.fullBleed || !results.stickyGallery.stuck
    || !results.stickyGallery.unstuck || results.stickyGallery.topRadius !== '0px') {
    throw new Error('gallery sticky quickbar failed: ' + JSON.stringify(results.stickyGallery));
  }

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
    const ops = document.querySelector('#recipesView .sticky-ops');
    const stickyOps = !!ops && getComputedStyle(ops).position === 'sticky'
      && !!ops.querySelector('.module-toolbar') && !!ops.querySelector('.snippet-cat-tabs')
      && ops.classList.contains('ops-inline') && !!ops.querySelector('.tab-seg');
    return { hasFillBtn: !!btn, hasCopyJson, preview, stickyOps };
  })()`);
  if (!results.recipeVars?.hasFillBtn || !results.recipeVars.hasCopyJson || !results.recipeVars.preview.includes('樱花') || results.recipeVars.preview.includes('{{主题}}') || !results.recipeVars.stickyOps) {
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
      stickyHead: (() => {
        const ops = document.querySelector('#analyticsView .sticky-ops');
        return !!ops && getComputedStyle(ops).position === 'sticky' && !!ops.querySelector('.analytics-head') && !ops.querySelector('h2');
      })(),
    };
    if (overview.kpiCount !== 4 || overview.trendCols !== 14 || overview.legendRows < 6 || overview.duplicateTooltips !== 0 || overview.mainOverflowX !== 'hidden' || !overview.stickyHead) {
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

  // 4.2 提示标：全站只有一层浮层、按视口夹取与翻转、不叠加原生 title
  results.tooltips = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const layers = () => [...document.querySelectorAll('.tip-layer')];
    let base = [...document.querySelectorAll('.info-tip')].find((e) => e.getClientRects().length > 0);
    let created = false;
    if (!base) {
      base = document.createElement('span');
      base.className = 'info-tip';
      base.dataset.tip = '测试提示：浮层必须夹取在视口内，并在下方空间不足时向上翻转。';
      base.style.position = 'fixed';
      base.style.left = '40%';
      base.style.top = '40%';
      document.body.appendChild(base);
      created = true;
    }
    base.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    await sleep(80);
    const first = layers()[0];
    const firstRect = first ? first.getBoundingClientRect() : null;
    const shown = !!first && !first.hidden && first.textContent === (base.dataset.tip || '');
    const inViewport = !!firstRect && firstRect.left >= -0.5 && firstRect.right <= vw + 0.5 && firstRect.top >= -0.5 && firstRect.bottom <= vh + 0.5;
    base.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    await sleep(80);
    const hiddenAfterOut = !first || first.hidden;

    // 贴右下角的提示标：浮层必须夹取在视口内，并向上翻转
    const probe = base.cloneNode(true);
    probe.style.position = 'fixed';
    probe.style.right = '2px';
    probe.style.bottom = '2px';
    probe.style.zIndex = '9999';
    document.body.appendChild(probe);
    probe.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    await sleep(120);
    const layer = layers()[0];
    const rect = layer.getBoundingClientRect();
    const probeRect = probe.getBoundingClientRect();
    const clamped = rect.left >= -0.5 && rect.right <= vw + 0.5 && rect.top >= -0.5 && rect.bottom <= vh + 0.5;
    const flipped = rect.bottom <= probeRect.top + 0.5;
    const layerCount = layers().length;
    const noNativeAfter = !document.querySelector('.info-tip[title]');
    probe.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    probe.remove();
    if (created) base.remove();
    await sleep(80);
    return { shown, inViewport, hiddenAfterOut, clamped, flipped, layerCount, noNativeAfter, hiddenAfterProbe: !layer || layer.hidden };
  })()`);
  const tp = results.tooltips || {};
  if (tp.noTip || !tp.shown || !tp.inViewport || !tp.hiddenAfterOut || !tp.clamped || !tp.flipped || tp.layerCount !== 1 || !tp.noNativeAfter || !tp.hiddenAfterProbe) {
    throw new Error('tooltip layer failed: ' + JSON.stringify(tp));
  }

  // 4.1 LoRA 多选批量条、右键删除菜单与二次确认（只取消，不真正删除夹具文件）
  results.loraManage = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#sideNav [data-view="loras"]').click();
    let cards = [];
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      cards = [...document.querySelectorAll('#lorasView .lora-card[data-file-path]')]
        .filter((c) => c.dataset.filePath);
      if (cards.length >= 2) break;
    }
    if (cards.length < 2) return { cards: cards.length };

    const visibleCards = () => [...document.querySelectorAll('#lorasView .lora-card[data-file-path]')]
      .filter((c) => c.dataset.filePath);
    // 每张卡片只应有一个勾选框，且不允许被全局 input 最小尺寸撑成第二个大白框。
    const checkAudit = () => {
      const perCard = visibleCards().map((c) => c.querySelectorAll('.lora-select-check input[type="checkbox"]').length);
      const inputs = [...document.querySelectorAll('#lorasView .lora-select-check input[type="checkbox"]')];
      const maxInputSide = Math.max(0, ...inputs.map((i) => Math.max(i.getBoundingClientRect().width, i.getBoundingClientRect().height)));
      const labelAtTopLeft = [...document.querySelectorAll('#lorasView .module-card-cover-wrap')]
        .filter((w) => w.querySelector('.lora-select-check'))
        .every((w) => {
          const l = w.querySelector('.lora-select-check');
          return l.offsetLeft >= 0 && l.offsetLeft <= 12 && l.offsetTop >= 0 && l.offsetTop <= 12 && l.offsetWidth <= 26;
        });
      const strayLarge = [...document.querySelectorAll('#lorasView input[type="checkbox"]')]
        .filter((i) => i.getBoundingClientRect().width > 24 || i.getBoundingClientRect().height > 24).length;
      const appearanceNone = inputs.length > 0 && inputs.every((i) => getComputedStyle(i).appearance === 'none');
      const labelsPlain = [...document.querySelectorAll('#lorasView .lora-select-check')].every((l) => {
        const cs = getComputedStyle(l);
        return cs.backgroundColor === 'rgba(0, 0, 0, 0)' && parseFloat(cs.borderTopWidth) === 0;
      });
      return {
        onePerCard: perCard.length === visibleCards().length && perCard.every((n) => n === 1),
        maxInputSide: Math.round(maxInputSide * 10) / 10,
        strayLarge,
        labelNearLeft: labelAtTopLeft,
        appearanceNone,
        labelsPlain,
      };
    };
    const checkBefore = checkAudit();
    const checkAt = (index) => document.querySelectorAll('#lorasView .lora-select-check input')[index];
    checkAt(0)?.click();
    await sleep(180);
    checkAt(1)?.click();
    await sleep(250);
    cards = visibleCards();
    const bar = document.querySelector('#lorasView .lora-batch-bar');
    const selectedText = bar?.querySelector('.batch-stat')?.textContent || '';
    const batchDeleteText = [...(bar?.querySelectorAll('button') || [])]
      .map((b) => b.textContent).find((t) => t.includes('删除权重')) || '';

    visibleCards()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }));
    await sleep(200);
    const menu = document.querySelector('.ctx-menu');
    const menuText = menu?.innerText || '';
    const deleteItem = [...(menu?.querySelectorAll('button.ctx-item') || [])]
      .find((b) => b.textContent.includes('仅删除'));
    deleteItem?.click();
    await sleep(300);

    const confirmOpen = !document.getElementById('confirmDialog').hidden;
    const confirmTitle = document.getElementById('confirmTitle').textContent;
    const confirmText = document.getElementById('confirmMessage').textContent;
    document.getElementById('confirmCancelBtn')?.click();
    await sleep(200);

    const clearBtn = [...document.querySelectorAll('#lorasView .lora-batch-bar button')]
      .find((b) => b.textContent.includes('取消选择'));
    clearBtn?.click();
    await sleep(150);

    visibleCards()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 260 }));
    await sleep(200);
    const singleMenuText = document.querySelector('.ctx-menu')?.innerText || '';
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const loraOps = document.querySelector('#lorasView .sticky-ops');
    const loraStickyOps = !!loraOps && getComputedStyle(loraOps).position === 'sticky'
      && loraOps.classList.contains('ops-inline') && loraOps.classList.contains('lora-ops')
      && !!loraOps.querySelector('.module-toolbar') && !!loraOps.querySelector('.lora-selection-host');

    return {
      cards: cards.length,
      loraStickyOps,
      checkBefore,
      checkAfter: checkAudit(),
      selectedText,
      batchDeleteText,
      hasBatchMenu: menuText.includes('仅删除 2 个 LoRA 权重') && menuText.includes('移入系统回收站'),
      confirmOpen,
      confirmTitle,
      confirmOnlyWeights: confirmText.includes('仅删除本地 LoRA 权重文件'),
      confirmMentionsImages: confirmText.includes('不会删除任何已生成图片'),
      confirmMentionsRecycle: confirmText.includes('Windows 系统回收站'),
      confirmKeepsHistory: confirmText.includes('使用统计') && confirmText.includes('卡片备注'),
      singleHasFolder: singleMenuText.includes('打开所在文件夹'),
      singleHasDelete: singleMenuText.includes('仅删除 LoRA 权重（移入系统回收站）'),
    };
  })()`);
  if (!results.loraManage || results.loraManage.cards < 2
    || !results.loraManage.loraStickyOps
    || !results.loraManage.checkBefore.onePerCard || results.loraManage.checkBefore.strayLarge !== 0
    || results.loraManage.checkBefore.maxInputSide > 18 || !results.loraManage.checkBefore.labelNearLeft
    || !results.loraManage.checkBefore.appearanceNone || !results.loraManage.checkBefore.labelsPlain
    || !results.loraManage.checkAfter.onePerCard || results.loraManage.checkAfter.maxInputSide > 18
    || !results.loraManage.selectedText.includes('2 个')
    || !results.loraManage.batchDeleteText.includes('删除权重（2）')
    || !results.loraManage.hasBatchMenu
    || !results.loraManage.confirmOpen
    || !results.loraManage.confirmTitle.includes('仅删除 LoRA 权重')
    || !results.loraManage.confirmOnlyWeights
    || !results.loraManage.confirmMentionsImages
    || !results.loraManage.confirmMentionsRecycle
    || !results.loraManage.confirmKeepsHistory
    || !results.loraManage.singleHasFolder
    || !results.loraManage.singleHasDelete) {
    throw new Error('lora manage UI failed: ' + JSON.stringify(results.loraManage));
  }

  // 5. 细化任务页面：ComfyUI 实时队列只读面板
  results.queuePanel = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelector('#sideNav [data-view="refine"]').click();
    let panel = null;
    for (let i = 0; i < 40; i++) {
      await sleep(300);
      panel = document.getElementById('refineQueuePanel');
      if (panel) break;
    }
    const text = panel?.innerText || '';
    const ops = document.querySelector('#refineView .sticky-ops');
    const stickyHead = !!ops && getComputedStyle(ops).position === 'sticky'
      && !!ops.querySelector('.refine-page-head') && !ops.querySelector('h2');
    return { exists: !!panel, text: text.slice(0, 160), stickyHead };
  })()`);
  if (!results.queuePanel?.exists || !/ComfyUI|实时队列|未连接/.test(results.queuePanel.text) || !results.queuePanel.stickyHead) throw new Error('queue panel UI failed: ' + JSON.stringify(results.queuePanel));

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

  // 7. 对比弹窗：图位缩略图 / 换图选择器 / 滑动对比（键盘 + 拖动）/ 像素差分
  results.compareModes = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const cards = document.querySelectorAll('#grid [data-fullpath]');
    cards[0].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    cards[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    await sleep(300);
    document.getElementById('batchCompareBtn').click();
    await sleep(1400);
    const box = document.getElementById('compareModalBox');
    const splitPanes = box.querySelectorAll('.compare-pane').length;
    const slots = box.querySelectorAll('.compare-slot').length;
    const slotThumbs = box.querySelectorAll('.compare-slot img').length;
    const legacySelects = box.querySelectorAll('select').length;
    const closeIsIcon = !!box.querySelector('.compare-close-btn svg');
    const modePad = parseFloat(getComputedStyle(box.querySelector('.compare-mode-bar')).paddingLeft) || 0;
    const hostPad = parseFloat(getComputedStyle(box.querySelector('.compare-stage-host')).paddingLeft) || 0;

    // 换图选择器：点图位打开小图网格，Esc 只关选择器、弹层保持打开
    box.querySelector('.compare-slot').click();
    await sleep(300);
    const picker = document.querySelector('.compare-picker');
    const pickerItems = picker ? picker.querySelectorAll('.compare-picker-item').length : 0;
    const pickerInViewport = (() => {
      if (!picker) return false;
      const r = picker.getBoundingClientRect();
      return r.left >= -0.5 && r.right <= document.documentElement.clientWidth + 0.5 && r.top >= -0.5 && r.bottom <= document.documentElement.clientHeight + 0.5;
    })();
    document.querySelector('#compareModalBox .compare-slot').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(200);
    const pickerClosed = !document.querySelector('.compare-picker');
    const modalStillOpen = !document.getElementById('compareModal').hidden;

    // 滑动对比：画框不超出舞台、键盘与拖动都能移动分界、没有重复的 range 控件
    box.querySelector('[data-compare-mode="slider"]').click();
    await sleep(900);
    const frame = box.querySelector('.compare-slider-frame');
    const frameRect = frame?.getBoundingClientRect();
    const bodyRect = box.querySelector('.compare-slider-body')?.getBoundingClientRect();
    const frameFits = !!frameRect && !!bodyRect && frameRect.width <= bodyRect.width + 1 && frameRect.height <= bodyRect.height + 1;
    const imgs = box.querySelectorAll('.compare-slider-frame img').length;
    const noRange = !box.querySelector('.compare-slider-range');
    frame?.focus();
    frame?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await sleep(150);
    const clipAfterKey = box.querySelector('.compare-slider-top')?.style.clipPath || '';
    if (frame && frameRect) {
      const x = frameRect.left + frameRect.width * 0.3;
      const fire = (type) => frame.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: frameRect.top + 10, button: 0, pointerId: 1 }));
      fire('pointerdown'); fire('pointermove'); fire('pointerup');
    }
    await sleep(150);
    const clipAfterDrag = box.querySelector('.compare-slider-top')?.style.clipPath || '';
    const ariaNow = frame?.getAttribute('aria-valuenow') || '';

    // 像素差分：画布 + 图例 + 统计
    box.querySelector('[data-compare-mode="diff"]').click();
    let diffOk = false;
    let canvasW = 0;
    let statsText = '';
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const canvas = box.querySelector('.compare-diff-canvas');
      canvasW = canvas?.width || 0;
      statsText = box.querySelector('.compare-diff-stats')?.innerText || '';
      if (canvasW > 0 && /差异像素/.test(statsText)) { diffOk = true; break; }
    }
    const legend = !!box.querySelector('.compare-diff-scale');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(200);
    document.getElementById('batchBackBtn')?.click();
    await sleep(300);
    return {
      splitPanes, slots, slotThumbs, legacySelects, closeIsIcon, modePad, hostPad,
      pickerItems, pickerInViewport, pickerClosed, modalStillOpen,
      frameFits, imgs, noRange, clipAfterKey, clipAfterDrag, ariaNow,
      diffOk, canvasW, legend, statsText: statsText.slice(0, 80),
    };
  })()`);
  const cm = results.compareModes || {};
  if (cm.splitPanes !== 2 || cm.slots !== 2 || cm.slotThumbs !== 2 || cm.legacySelects !== 0 || !cm.closeIsIcon
    || !(cm.modePad > 0) || !(cm.hostPad > 0)
    || !(cm.pickerItems >= 2) || !cm.pickerInViewport || !cm.pickerClosed || !cm.modalStillOpen
    || !cm.frameFits || cm.imgs !== 2 || !cm.noRange
    || !cm.clipAfterKey.includes('52%') || !cm.clipAfterDrag.includes('70%') || cm.ariaNow !== '30'
    || !cm.diffOk || !cm.legend) {
    throw new Error('compare modes UI failed: ' + JSON.stringify(cm));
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