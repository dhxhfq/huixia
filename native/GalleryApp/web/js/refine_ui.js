import {
  API_BASE, ackRefineJobs, batchQueueRefine, cancelRefineJob, deleteRefinePreset, detectComfyService, getComfyService, getRefineJobs, getRefineLineage,
  getRefineOptions, getRefinePresets, getRefineQueueDetail, prepareRefine, queueRefine, retryRefineJob, saveComfyServiceConfig,
  saveRefinePreset, startComfyService, stopComfyService,
} from './api.js';
import { h, clear, infoTip, setTip } from './dom.js';
import { askConfirm, elements, showToast } from './view.js';
import { openCustomModal, showFormModal } from './modal.js';
import { state, uiHooks } from './state.js';

const STATUS_LABELS = { queued: '排队中', running: '运行中', success: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
const ACTIVE = new Set(['queued', 'running']);
const TERMINAL = new Set(['success', 'failed', 'cancelled', 'interrupted']);
const MODE_LABELS = { img2img: '轻量重绘', upscale: '模型放大' };

let hooks = { switchView: null, loadImages: null, openImage: null };
let pollBusy = false;
let pageTimer = null;
let pageBusy = false;
let serviceActionBusy = false;
let lineageToken = 0;
let refineToastEl = null;

export function initRefineModule(nextHooks) {
  hooks = { ...hooks, ...nextHooks };
  uiHooks.openRefineDialog = (payload) => void openRefineDialog(payload || {});
  uiHooks.openRefineTasks = () => openRefineTasksPage();
  elements.refineBtn?.addEventListener('click', () => {
    const f = state.files[state.activeIndex];
    if (!f) { showToast('请先打开一张图片'); return; }
    if (state.mode === 'recycle') { showToast('回收站内的图片不支持细化，请先恢复后再操作'); return; }
    void openRefineDialog({ path: f.fullpath });
  });
  elements.batchRefineBtn?.addEventListener('click', () => { void openBatchRefineDialog(); });
  setInterval(() => { if (!document.visibilityState || document.visibilityState === 'visible') void pollJobs(); }, 3000);
  setTimeout(() => void pollJobs(), 800);
}

function errText(e) {
  const msg = String(e?.message || e || '未知错误');
  try {
    const obj = JSON.parse(msg);
    if (obj && typeof obj === 'object') {
      let t = obj.error || msg;
      if (Array.isArray(obj.issues) && obj.issues.length) t += '：' + obj.issues.join('；');
      return t;
    }
  } catch { /* 非 JSON 错误文本 */ }
  return msg;
}

function formatTime(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function toInt(v, def) { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : def; }
function toFloat(v, def) { const n = Number(v); return Number.isFinite(n) ? n : def; }
function closeShortcutsModal() { const m = document.getElementById('shortcutsModal'); if (m) m.hidden = true; }

// ---------------------------------------------------------------------------
// 全局轮询：侧栏「细化任务」角标 + 完成通知
// ---------------------------------------------------------------------------
function updateBadge(data) {
  const badge = elements.refineBadge;
  if (!badge) return;
  const active = Number(data?.active_count || 0);
  const un = Number(data?.unnotified_count || 0);
  badge.hidden = active <= 0;
  badge.textContent = String(active);
  badge.title = active > 0 ? `${active} 个细化任务进行中` : '';
  void un;
}

async function pollJobs() {
  if (pollBusy) return;
  pollBusy = true;
  try {
    const data = await getRefineJobs(30);
    const unnotified = (data.jobs || []).filter((j) => !j.notified && TERMINAL.has(j.status));
    if (unnotified.length) {
      notifyJobDone(unnotified[0]);
      if (unnotified.some((j) => j.status === 'success') && typeof hooks.onRefineDone === 'function') hooks.onRefineDone(unnotified.find((j) => j.status === 'success'));
      try { await ackRefineJobs(unnotified.map((j) => j.id)); } catch { /* 下次轮询重试 */ }
      data.unnotified_count = 0;
    }
    updateBadge(data);
  } catch { /* 静默重试 */ } finally { pollBusy = false; }
}

function notifyJobDone(job) {
  const ok = job.status === 'success';
  const label = STATUS_LABELS[job.status] || job.status;
  const text = ok
    ? `细化任务 #${job.id} 已完成：${job.source_name}（${job.mode_label || MODE_LABELS[job.mode] || job.mode}）`
    : `细化任务 #${job.id} ${label}：${job.source_name}${job.error ? ' — ' + job.error : ''}`;
  if (refineToastEl) refineToastEl.remove();
  const el = h('div', { class: 'refine-toast', role: 'status' }, h('span', { style: 'flex:1;', text }));
  const out = (job.outputs || []).find((o) => o.exists && o.local_path);
  if (ok && out) {
    el.appendChild(h('button', {
      class: 'button button-primary', style: 'font-size:12px;padding:3px 10px;white-space:nowrap;', text: '查看结果',
      on: { click: () => { el.remove(); refineToastEl = null; void locateResult(job); } },
    }));
  }
  el.appendChild(h('button', {
    class: 'button', style: 'font-size:12px;padding:3px 10px;white-space:nowrap;', text: '任务列表',
    on: { click: () => { el.remove(); refineToastEl = null; void openRefineTasksPage(); } },
  }));
  document.body.appendChild(el);
  refineToastEl = el;
  setTimeout(() => { if (refineToastEl === el) { el.remove(); refineToastEl = null; } }, 9000);
}

// ---------------------------------------------------------------------------
// 定位图片（结果 / 原图 / 血缘跳转）
// ---------------------------------------------------------------------------
async function openByPath(path) {
  if (!path) return;
  const lower = String(path).toLowerCase();
  let idx = state.files.findIndex((f) => f.fullpath && f.fullpath.toLowerCase() === lower);
  if (idx >= 0 && hooks.openImage) { void hooks.openImage(idx); return; }
  if (hooks.switchView) {
    hooks.switchView('album');
    if (hooks.loadImages) { try { await hooks.loadImages(); } catch { /* 忽略 */ } }
    idx = state.files.findIndex((f) => f.fullpath && f.fullpath.toLowerCase() === lower);
    if (idx >= 0 && hooks.openImage) { void hooks.openImage(idx); return; }
  }
  showToast('未在当前图库列表中找到该图片（可能已被移除或不在当前筛选范围）：' + String(path).split(/[\\/]/).pop());
}

async function locateResult(job) {
  const out = (job.outputs || []).find((o) => o.exists && o.local_path);
  if (!out) { showToast(job.error || '任务没有可查看的结果图'); return; }
  await openByPath(out.local_path);
}

// ---------------------------------------------------------------------------
// 细化任务一级页面
// ---------------------------------------------------------------------------
async function openRefineTasksPage() {
  if (hooks.switchView) {
    hooks.switchView('refine');
    return;
  }
  await loadRefineView();
}

function stopPageTimer() {
  if (pageTimer) { clearInterval(pageTimer); pageTimer = null; }
}

export async function loadRefineView() {
  const host = document.getElementById('refineView');
  if (!host) return;
  stopPageTimer();
  clear(host);

  const runningKpi = h('div', { class: 'refine-kpi is-running' },
    h('div', { class: 'refine-kpi-label', text: '运行中' }),
    h('div', { class: 'refine-kpi-value', id: 'refineKpiRunning', text: '—' }),
    h('div', { class: 'refine-kpi-meter' }, h('i', { id: 'refineBarRunning' })));
  const waitingKpi = h('div', { class: 'refine-kpi is-waiting' },
    h('div', { class: 'refine-kpi-label', text: '等待中' }),
    h('div', { class: 'refine-kpi-value', id: 'refineKpiWaiting', text: '—' }),
    h('div', { class: 'refine-kpi-meter' }, h('i', { id: 'refineBarWaiting' })));
  const doneKpi = h('div', { class: 'refine-kpi is-ok' },
    h('div', { class: 'refine-kpi-label', text: '最近完成（近 30 条）' }),
    h('div', { class: 'refine-kpi-value', id: 'refineKpiDone', text: '—' }),
    h('div', { class: 'refine-kpi-meter' }, h('i', { id: 'refineBarDone' })));
  const comfyKpi = h('div', { class: 'refine-kpi is-comfy' },
    h('div', { class: 'refine-kpi-label', text: 'ComfyUI / 内存' }),
    h('div', { class: 'refine-kpi-value', id: 'refineKpiComfy', style: 'font-size:16px;line-height:1.5;', text: '检测中' }),
    h('div', { class: 'refine-kpi-meter' }, h('i', { id: 'refineBarComfy' })));
  const distHost = h('div', { class: 'refine-dist', id: 'refineDistHost' });
  const serviceHost = h('div', { id: 'refineServiceHost' });
  const queueHost = h('div', { id: 'refineQueueHost' });
  const listBox = h('div', { class: 'refine-jobs-list', id: 'refineJobsList' });

  host.appendChild(h('div', { class: 'refine-page' },
    h('div', { class: 'sticky-ops' },
      h('div', { class: 'refine-page-head' },
        h('p', { class: 'refine-page-sub' },
          h('span', { text: '后台跟踪重绘与放大任务；完成后自动回流图库并记录血缘，可直接对比、重试或查看结果。' }),
          infoTip('上方三张指标卡只统计绘匣自己的细化任务；「ComfyUI / 内存」与下方实时队列反映 ComfyUI 引擎本身（含外部提交的任务，绘匣任务会标注）。')),
        h('button', { class: 'button', text: '刷新', on: { click: () => void refreshPage() } }))),
    h('div', { class: 'refine-kpi-grid' }, runningKpi, waitingKpi, doneKpi, comfyKpi),
    h('section', { class: 'refine-panel refine-dist-panel' },
      h('div', { class: 'refine-panel-head' }, h('div', { class: 'refine-panel-title', text: '任务分布' })),
      distHost),
    h('section', { class: 'refine-panel refine-service-panel' }, serviceHost),
    h('section', { class: 'refine-panel' },
      h('div', { class: 'refine-panel-head' }, h('div', { class: 'refine-panel-title', text: 'ComfyUI 实时队列' })),
      queueHost),
    h('section', { class: 'refine-panel' },
      h('div', { class: 'refine-panel-head' }, h('div', { class: 'refine-panel-title', text: '任务记录' })),
      listBox)));

  await refreshPage();
  pageTimer = setInterval(() => {
    if (!host.isConnected || host.hidden || document.visibilityState !== 'visible') { stopPageTimer(); return; }
    void refreshPage();
  }, 2500);
}

async function refreshPage() {
  if (pageBusy) return;
  const listBox = document.getElementById('refineJobsList');
  const queueHost = document.getElementById('refineQueueHost');
  const serviceHost = document.getElementById('refineServiceHost');
  if (!listBox || !queueHost || !serviceHost) { stopPageTimer(); return; }
  pageBusy = true;
  try {
    const [jobsData] = await Promise.all([
      getRefineJobs(30).catch((e) => {
        if (!listBox.childElementCount) {
          clear(listBox);
          listBox.appendChild(h('div', { class: 'module-card-meta', text: '读取任务失败：' + errText(e) }));
        }
        return { jobs: [] };
      }),
      refreshQueuePanel(queueHost).catch(() => {}),
      refreshServicePanel(serviceHost).catch(() => {}),
    ]);
    const jobs = jobsData.jobs || [];
    updateBadge(jobsData);
    updateJobKpis(jobs);
    renderJobs(listBox, jobs, () => void refreshPage());
  } finally { pageBusy = false; }
}

function updateJobKpis(jobs) {
  const counts = {
    running: jobs.filter((j) => j.status === 'running').length,
    queued: jobs.filter((j) => j.status === 'queued').length,
    success: jobs.filter((j) => j.status === 'success').length,
    failed: jobs.filter((j) => ['failed', 'cancelled', 'interrupted'].includes(j.status)).length,
  };
  const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  const setBar = (id, value, max) => { const el = document.getElementById(id); if (el) el.style.width = `${max > 0 ? Math.max(value > 0 ? 6 : 0, Math.round(value / max * 100)) : 0}%`; };
  setText('refineKpiRunning', String(counts.running));
  setText('refineKpiWaiting', String(counts.queued));
  setText('refineKpiDone', String(counts.success));
  const maxKpi = Math.max(1, counts.running, counts.queued, counts.success);
  setBar('refineBarRunning', counts.running, maxKpi);
  setBar('refineBarWaiting', counts.queued, maxKpi);
  setBar('refineBarDone', counts.success, maxKpi);
  renderDistribution(jobs, counts);
}

function renderDistribution(jobs, counts) {
  const host = document.getElementById('refineDistHost');
  if (!host) return;
  clear(host);
  const total = jobs.length;
  if (!total) {
    host.appendChild(h('div', { class: 'refine-dist-empty', text: '暂无任务记录；发起细化或放大后，这里会显示状态构成。' }));
    return;
  }
  const segments = [
    { key: 'running', label: '运行中', value: counts.running, cls: 'is-running' },
    { key: 'queued', label: '等待中', value: counts.queued, cls: 'is-waiting' },
    { key: 'success', label: '已完成', value: counts.success, cls: 'is-success' },
    { key: 'failed', label: '异常/取消', value: counts.failed, cls: 'is-failed' },
  ].filter((s) => s.value > 0);
  const bar = h('div', { class: 'refine-dist-bar' });
  for (const seg of segments) {
    bar.appendChild(h('i', {
      class: `refine-dist-seg ${seg.cls}`,
      style: `width:${seg.value / total * 100}%`,
      title: `${seg.label} ${seg.value}`,
    }));
  }
  const legend = h('div', { class: 'refine-dist-legend' });
  for (const seg of segments) {
    legend.appendChild(h('span', { class: 'refine-dist-key' },
      h('i', { class: `refine-dot ${seg.cls}` }),
      h('b', { text: String(seg.value) }),
      h('span', { text: seg.label })));
  }
  host.appendChild(bar);
  host.appendChild(legend);
}

const SERVICE_TIP = '一键导入：自动探测本机 ComfyUI（先看正在监听当前端口的进程，再看环境变量与项目同级目录，最后有限扫描磁盘；候选必须同时有 main.py、nodes.py 与 comfy/ 目录，避免把无关的 Python 工程算进来），命中后写入目录与 Python；探测不到或没找到 Python 时请点「手动填写」。手动填写：目录需包含 main.py，Python 建议用 ComfyUI 自带的 .venv / venv。启动服务只在你点击时发生；绘匣不会改 ComfyUI 配置，也不会在队列失败时自动重启。关闭非绘匣启动的进程前会再次确认。地址不是本机回环时这里只读，不提供启停与配置。';
const CANDIDATE_SOURCES = { running: '正在运行', env: '环境变量 COMFYUI_DIR', sibling: '项目同级目录', scan: '磁盘扫描' };

function isPythonProcess(name) {
  return String(name || '').toLowerCase().startsWith('python');
}

function setComfyKpi(text, barWidth) {
  const value = document.getElementById('refineKpiComfy');
  if (value) value.textContent = text;
  const bar = document.getElementById('refineBarComfy');
  if (bar) bar.style.width = `${Math.max(0, Math.min(100, Number(barWidth) || 0))}%`;
}

async function refreshServicePanel(host) {
  if (!host || !host.isConnected || serviceActionBusy) return;
  let data = null;
  try { data = await getComfyService(); }
  catch {
    if (!host.isConnected) return;
    clear(host);
    host.className = 'refine-service is-offline';
    host.appendChild(h('div', { class: 'refine-service-info' },
      h('div', { class: 'refine-service-title' },
        h('span', { class: 'refine-service-dot' }),
        h('strong', { text: 'ComfyUI 引擎' }),
        h('span', { class: 'refine-service-state is-offline', text: '状态未知' })),
      h('div', { class: 'refine-service-meta', text: '读取服务状态失败，稍后自动重试。' })));
    setComfyKpi('状态未知', 0);
    return;
  }
  if (!host.isConnected) return;
  const svc = data.service || {};
  const cfg = svc.config || {};
  const online = Boolean(data.online);
  const starting = Boolean(svc.starting);
  const listenerPid = svc.listener_pid ?? null;
  const blocked = !online && !starting && listenerPid != null;
  const unconfigured = !cfg.valid;
  // 远程地址只读：既不能启停本机进程，也不该引导用户去填本机目录
  const manageable = svc.manageable !== false;
  const stateCls = online ? 'is-online' : starting ? 'is-starting' : blocked ? 'is-blocked' : 'is-offline';
  const stateText = online
    ? `在线${data.version ? ` · v${data.version}` : ''}`
    : !manageable ? '远程地址'
    : starting ? '启动中…' : blocked ? '端口被占用' : unconfigured ? '待配置' : '未运行';
  const queueLoad = online
    ? Math.min(100, Number(data.queue_running || 0) * 45 + Number(data.queue_pending || 0) * 12)
    : 0;

  const metaParts = [];
  if (online) metaParts.push(`运行 ${data.queue_running || 0} · 排队 ${data.queue_pending || 0}`);
  if (typeof data.ram_free_gb === 'number' && data.ram_free_gb > 0) metaParts.push(`可用内存 ${data.ram_free_gb} GB`);
  if (svc.pid) metaParts.push(`PID ${svc.pid}${svc.managed ? ' · 绘匣托管' : ' · 外部进程'}`);
  if (starting) metaParts.push('正在启动，模型加载可能需要几十秒');
  if (!manageable) {
    metaParts.push(svc.reason || '当前 ComfyUI 地址不是本机回环地址；绘匣不能管理远程服务进程');
  } else if (blocked) {
    const who = `${svc.process_name || '其他进程'}（PID ${listenerPid}）`;
    metaParts.push(`端口 ${svc.port ?? ''} 已被 ${who} 占用`);
    metaParts.push(isPythonProcess(svc.process_name)
      ? '它可能就是你的 ComfyUI：若在别的端口运行，请在设置里把 ComfyUI 地址改成它实际监听的端口'
      : '绘匣不会结束非 Python 进程，请先自行关闭它');
  } else if (!online && unconfigured) {
    metaParts.push(cfg.error || '尚未配置 ComfyUI 目录与 Python');
    metaParts.push('点「手动填写」补全后即可启动');
  } else if (!online && cfg.dir) {
    metaParts.push(shortPath(cfg.dir));
    metaParts.push(`未在 ${data.origin || '当前地址'} 监听到服务`);
  }

  clear(host);
  host.className = `refine-service ${stateCls}`;
  const info = h('div', { class: 'refine-service-info' },
    h('div', { class: 'refine-service-title' },
      h('span', { class: 'refine-service-dot' }),
      h('strong', { text: 'ComfyUI 引擎' }),
      h('span', { class: `refine-service-state ${stateCls}`, text: stateText }),
      infoTip(SERVICE_TIP)),
    h('div', { class: 'refine-service-meta', text: metaParts.join('　') || data.origin || '' }),
    h('div', { class: 'refine-service-meter' }, h('i', { style: `width:${queueLoad}%` })));
  host.appendChild(info);

  const actions = h('div', { class: 'refine-service-actions' });
  if (manageable) {
    if (!online && !blocked) {
      actions.appendChild(h('button', {
        class: 'button button-primary', type: 'button',
        text: starting ? '启动中…' : '启动服务',
        disabled: starting || serviceActionBusy || !cfg.valid,
        on: { click: () => void startComfyFromUi() },
      }));
    }
    // 只对 Python 进程提供「关闭服务」：非 Python 进程即使占用端口也拒绝结束（后端同样会拦），不在界面上给出做不到的按钮
    if (svc.can_stop && isPythonProcess(svc.process_name)) {
      actions.appendChild(h('button', {
        class: 'button refine-stop-btn', type: 'button',
        text: '关闭服务',
        disabled: serviceActionBusy,
        on: { click: () => void stopComfyFromUi() },
      }));
    }
    actions.appendChild(h('button', {
      class: 'button', type: 'button', text: '一键导入',
      disabled: serviceActionBusy,
      on: { click: () => void importComfyConfig() },
    }));
    actions.appendChild(h('button', {
      class: 'button', type: 'button', text: '手动填写',
      disabled: serviceActionBusy,
      on: { click: () => void editComfyConfig(cfg) },
    }));
    host.appendChild(actions);
  }

  // 「ComfyUI / 内存」指标卡只由本面板写入，避免任务指标与引擎状态互相覆盖
  const kpiText = online
    ? (typeof data.ram_free_gb === 'number' && data.ram_free_gb > 0 ? `${data.ram_free_gb} GB 可用` : '在线')
    : stateText;
  setComfyKpi(kpiText, online ? Math.max(18, 100 - queueLoad) : 0);
}

function shortPath(path) {
  const s = String(path || '');
  if (s.length <= 58) return s;
  const parts = s.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 3) return s;
  return '…/' + parts.slice(-3).join('/');
}

function candidateMeta(c) {
  const parts = [CANDIDATE_SOURCES[c.source] || '探测'];
  if (c.running && c.port) parts.push(`监听端口 ${c.port}`);
  parts.push(c.valid ? 'Python 已找到' : '未找到 Python，导入后需手动补全');
  return parts.join(' · ');
}

function chooseCandidate(candidates, origin) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      closeShortcutsModal();
      resolve(value);
    };
    const modal = document.getElementById('shortcutsModal');
    const closeBtn = document.getElementById('shortcutsCloseBtn');
    const portMismatch = candidates.find((c) => c.running && c.port && origin && !origin.endsWith(`:${c.port}`));
    openCustomModal('选择 ComfyUI 实例', (box) => {
      box.appendChild(h('p', { class: 'modal-note', text: '探测到多个 ComfyUI 目录，选择一个导入。导入只写入绘匣的启动配置，不会改动 ComfyUI 本身。' }));
      if (portMismatch) {
        box.appendChild(h('p', {
          class: 'modal-note',
          style: 'background:#fff4d6;color:#8a5a00;',
          text: `注意：正在运行的实例监听在端口 ${portMismatch.port}，而绘匣当前连接地址是 ${origin}。导入不会改地址；如连不上，请在设置里把 ComfyUI 地址改成 http://127.0.0.1:${portMismatch.port}。`,
        }));
      }
      const list = h('div', { class: 'refine-candidate-list' });
      for (const c of candidates) {
        list.appendChild(h('div', { class: 'refine-candidate' },
          h('div', { style: 'min-width:0;' },
            h('div', { class: 'refine-candidate-path', text: c.dir, title: c.dir }),
            h('div', { class: 'refine-candidate-meta', text: candidateMeta(c) })),
          h('button', { class: 'button button-primary', type: 'button', text: '导入这个', on: { click: () => finish(c) } })));
      }
      box.appendChild(list);
    }, '取消');
    closeBtn?.addEventListener('click', () => finish(null), { once: true });
    modal?.addEventListener('click', (e) => { if (e.target === modal) finish(null); }, { once: true });
  });
}

async function importComfyConfig() {
  if (serviceActionBusy) return;
  serviceActionBusy = true;
  try {
    const res = await detectComfyService();
    const candidates = (res.candidates || []).filter((c) => c && c.dir);
    if (!candidates.length) {
      showToast(res.truncated
        ? '磁盘扫描已达上限仍未找到 ComfyUI，请点「手动填写」指定目录与 Python'
        : '未探测到本机 ComfyUI，请点「手动填写」指定目录与 Python');
      return;
    }
    const pick = candidates.length === 1 ? candidates[0] : await chooseCandidate(candidates, res.origin || '');
    if (!pick) return;
    await saveComfyServiceConfig({ dir: pick.dir, python: pick.python || '', args: '' });
    showToast(pick.valid
      ? `已导入引擎配置：${shortPath(pick.dir)}`
      : '已导入目录，但没找到可用的 Python，请点「手动填写」补全');
  } catch (e) {
    showToast('一键导入失败：' + errText(e));
  } finally {
    serviceActionBusy = false;
    await refreshPage();
  }
}

async function startComfyFromUi() {
  if (serviceActionBusy) return;
  serviceActionBusy = true;
  try {
    const res = await startComfyService();
    if (res.already_online) showToast('ComfyUI 已在运行');
    else showToast('已发起启动，模型加载可能需要几十秒');
  } catch (e) {
    showToast('启动失败：' + errText(e));
  } finally {
    serviceActionBusy = false;
    await refreshPage();
  }
}

async function stopComfyFromUi() {
  if (serviceActionBusy) return;
  serviceActionBusy = true;
  try {
    let res = await stopComfyService(false);
    if (res.requires_confirm) {
      const ok = await askConfirm(res.message || '该 ComfyUI 不是由绘匣启动，确认强制关闭？', '关闭外部 ComfyUI', '强制关闭');
      if (!ok) return;
      res = await stopComfyService(true);
    }
    if (res.stopped) showToast(res.already_stopped ? 'ComfyUI 已处于停止状态' : 'ComfyUI 服务已关闭');
  } catch (e) {
    showToast('关闭失败：' + errText(e));
  } finally {
    serviceActionBusy = false;
    await refreshPage();
  }
}

async function editComfyConfig(cfg) {
  const values = await showFormModal({
    title: '手动填写 ComfyUI 启动配置',
    okLabel: '保存设置',
    tip: '目录需包含 main.py；Python 建议使用 ComfyUI 自己的 .venv / venv。程序会自动追加 main.py --port；额外参数可填写 --cache-none 等，若自行填写 --port 则以填写值为准。只写入绘匣的启动配置，不会改动 ComfyUI 本身。',
    fields: [
      { name: 'dir', label: 'ComfyUI 目录', type: 'text', value: cfg.dir || '', placeholder: '例如 D:\\AI\\ComfyUI', help: 'ComfyUI 根目录（其下有 main.py）' },
      { name: 'python', label: 'Python 路径', type: 'text', value: cfg.python || '', placeholder: '例如 .venv\\Scripts\\python.exe', help: '留空则自动找 .venv / venv / python_embeded' },
      { name: 'args', label: '额外启动参数（可选）', type: 'textarea', rows: 3, value: cfg.args || '', placeholder: '例如 --cache-none --dont-upcast-attention' },
    ],
    validate: (v) => {
      if (!String(v.dir || '').trim()) return '请选择 ComfyUI 根目录';
      return '';
    },
  });
  if (!values) return;
  try {
    await saveComfyServiceConfig({ dir: values.dir, python: values.python, args: values.args });
    showToast('ComfyUI 启动配置已保存');
    await refreshPage();
  } catch (e) {
    showToast('保存失败：' + errText(e));
  }
}

function renderJobs(box, jobs, onChanged) {
  clear(box);
  if (!jobs.length) {
    box.appendChild(h('div', { class: 'refine-empty-state' },
      h('strong', { text: '暂无细化任务' }),
      h('span', { text: '在图库打开一张图片，选择「细化 / 放大」即可发起；批量选择后也可一次提交多张。' }),
      hooks.switchView ? h('button', { class: 'button button-primary', text: '去全部图片选择', on: { click: () => hooks.switchView('album') } }) : null));
    return;
  }
  for (const job of jobs) box.appendChild(buildJobCard(job, onChanged));
}

function buildJobCard(job, onChanged) {
  const card = h('article', { class: 'refine-job lift-card', dataset: { jobId: String(job.id) } });
  card.appendChild(h('div', { class: 'refine-job-head' },
    h('strong', { text: `#${job.id}` }),
    h('span', { class: `badge refine-job-status is-${job.status}`, text: STATUS_LABELS[job.status] || job.status }),
    h('span', { text: job.mode_label || MODE_LABELS[job.mode] || job.mode }),
    h('span', { style: 'color:var(--muted);font-size:12px;', text: formatTime(job.created_at) })));
  card.appendChild(h('div', { style: 'margin-top:3px;', text: `源图：${job.source_name}` }));
  if (job.params_summary) card.appendChild(h('div', { style: 'color:var(--muted);font-size:12px;margin-top:2px;', text: job.params_summary }));
  if (job.error) card.appendChild(h('div', { class: 'refine-job-error', text: job.error }));

  const outputs = (job.outputs || []).filter((o) => o.exists && o.local_path);
  if (outputs.length) {
    const outBox = h('div', { class: 'refine-job-outputs' });
    for (const o of outputs) {
      outBox.appendChild(h('img', {
        src: `${API_BASE}/image-thumbnail?path=${encodeURIComponent(o.local_path)}&size=200x200&t=${job.updated_at || ''}`,
        alt: o.name, loading: 'lazy', title: `${o.name}（${o.source === 'downloaded' ? '已下载到细化结果目录' : '已认领本地输出文件'}）`,
        style: 'cursor:pointer;',
        on: { click: () => { closeShortcutsModal(); void openByPath(o.local_path); } },
      }));
    }
    card.appendChild(outBox);
  }

  const actions = h('div', { class: 'refine-job-actions' });
  if (ACTIVE.has(job.status)) {
    actions.appendChild(h('button', {
      class: 'button', text: '取消任务',
      on: {
        click: async () => {
          try { await cancelRefineJob(job.id); showToast(`任务 #${job.id} 已取消`); }
          catch (e) { showToast('取消失败：' + errText(e)); }
          onChanged();
          void pollJobs();
        },
      },
    }));
  }
  if (TERMINAL.has(job.status)) {
    actions.appendChild(h('button', {
      class: 'button', text: '按原参数重试',
      on: {
        click: async () => {
          try {
            const res = await retryRefineJob(job.id);
            showToast(`已重新提交为任务 #${res.job_id}（排队中）`);
          } catch (e) { showToast('重试失败：' + errText(e)); }
          onChanged();
          void pollJobs();
        },
      },
    }));
  }
  if (job.status === 'success' && outputs.length) {
    actions.appendChild(h('button', {
      class: 'button button-primary', text: '查看结果',
      on: { click: () => { closeShortcutsModal(); void locateResult(job); } },
    }));
    if (job.source_exists && uiHooks.openCompare) {
      actions.appendChild(h('button', {
        class: 'button', text: '与原图对比',
        on: {
          click: () => {
            closeShortcutsModal();
            uiHooks.openCompare([{ fullpath: job.source_path, name: job.source_name }, { fullpath: outputs[0].local_path, name: outputs[0].name }], { mode: 'slider' });
          },
        },
      }));
      actions.appendChild(h('button', {
        class: 'button', text: '像素差分',
        on: {
          click: () => {
            closeShortcutsModal();
            uiHooks.openCompare([{ fullpath: job.source_path, name: job.source_name }, { fullpath: outputs[0].local_path, name: outputs[0].name }], { mode: 'diff' });
          },
        },
      }));
    }
  }
  if (actions.childElementCount) card.appendChild(actions);
  return card;
}

// ---------------------------------------------------------------------------
// ComfyUI 实时队列面板（只读）：显示正在跑 / 排队中任务，标出哪些属于绘匣
// ---------------------------------------------------------------------------
async function refreshQueuePanel(host) {
  if (!host || !host.isConnected) return;
  let data = null;
  try { data = await getRefineQueueDetail(); }
  catch { data = { online: false, error_code: 'api_error' }; }
  if (!host.isConnected) return;
  clear(host);
  const panel = h('div', { class: 'refine-queue-panel', id: 'refineQueuePanel' });
  if (!data.online) {
    // 离线时只给出可执行的下一步，不把底层连接异常原文抛给用户
    const hint = data.error_code === 'api_error'
      ? '读取队列失败，稍后自动重试。'
      : `未在 ${data.origin || '当前地址'} 监听到 ComfyUI。配置好引擎后可在上方引擎卡片启动服务；绘匣不会自动启动或重启 ComfyUI。`;
    panel.appendChild(h('div', { class: 'refine-queue-head' },
      h('span', { class: 'badge warn', text: 'ComfyUI 未运行' }),
      h('span', { class: 'module-card-meta', text: hint })));
    host.appendChild(panel);
    return;
  }
  panel.appendChild(h('div', { class: 'refine-queue-head' },
    h('span', { class: 'badge ok', text: '实时队列只读' }),
    h('span', { class: 'module-card-meta', text: `${data.origin || ''}${data.version ? ' · v' + data.version : ''}` })));
  const describe = (item, stateText) => {
    const ours = Boolean(item.is_our_job);
    const label = ours
      ? `${stateText} · 绘匣任务 #${item.job_id}（${item.job_mode_label}）· ${item.job_source_name}`
      : `${stateText} · 外部任务（非绘匣提交）· ${item.node_count || 0} 个节点`;
    return h('div', { class: `refine-queue-item${ours ? ' ours' : ''}` },
      h('span', { text: `#${item.number ?? '?'}` }),
      h('span', { text: label }),
      h('span', { class: 'module-card-meta', text: item.prompt_id ? item.prompt_id.slice(0, 8) : '' }));
  };
  let shown = 0;
  for (const it of data.running || []) { panel.appendChild(describe(it, '运行中')); shown++; }
  for (const it of data.pending || []) { if (shown >= 8) break; panel.appendChild(describe(it, '排队中')); shown++; }
  if ((data.pending || []).length > 8) panel.appendChild(h('div', { class: 'module-card-meta', text: `… 队列还有 ${data.pending.length - 8} 个等待任务` }));
  if (!shown) panel.appendChild(h('div', { class: 'module-card-meta', text: '队列当前空闲。' }));
  host.appendChild(panel);
}

// ---------------------------------------------------------------------------
// 细化参数弹窗（发起任务）
// ---------------------------------------------------------------------------
async function openRefineDialog(payload) {
  const path = payload?.path || '';
  if (!path) { showToast('未指定源图'); return; }
  const fileName = String(path).split(/[\\/]/).pop();
  let opts = null;
  let loadError = '';
  let presets = [];
  try { opts = await getRefineOptions(path); } catch (e) { loadError = errText(e); }
  if (opts) { try { presets = (await getRefinePresets()).presets || []; } catch { /* 预设读取失败不阻塞 */ } }
  openCustomModal(`ComfyUI 细化 — ${fileName}`, (box) => {
    if (!opts) {
      box.appendChild(h('p', { class: 'modal-note', text: '无法读取细化选项：' + (loadError || '未知错误') }));
      return;
    }
    buildRefineDialog(box, opts, path, presets);
  }, '关闭', true);
}

// ---------------------------------------------------------------------------
// 批量细化流水线弹窗：选模式 / 预设 → 逐张服务端预检 → 通过的入队
// ---------------------------------------------------------------------------
async function openBatchRefineDialog() {
  const files = state.files.filter((f) => state.selectedPaths.has(f.fullpath));
  if (!files.length) { showToast('请先勾选要细化/放大的图片（可先点「进入批量」或 Ctrl 多选）'); return; }
  if (files.length > 50) { showToast('单次批量细化最多 50 张，请分批提交'); return; }
  let presets = [];
  try { presets = (await getRefinePresets()).presets || []; } catch { /* 忽略 */ }
  openCustomModal(`批量细化 — 已选 ${files.length} 张`, (box) => {
    const modeSel = h('select', { class: 'comfy-input' },
      h('option', { value: 'img2img', text: '轻量重绘（img2img）' }),
      h('option', { value: 'upscale', text: '模型放大（upscale）' }));
    const presetSel = h('select', { class: 'comfy-input' });
    const buildPresetOptions = () => {
      clear(presetSel);
      presetSel.appendChild(h('option', { value: '', text: '不使用预设（每张图按各自元数据与默认参数）' }));
      for (const p of presets) presetSel.appendChild(h('option', { value: String(p.id), text: `[${MODE_LABELS[p.mode] || p.mode}] ${p.name}` }));
    };
    buildPresetOptions();
    presetSel.addEventListener('change', () => {
      const p = presets.find((x) => String(x.id) === presetSel.value);
      if (p) modeSel.value = p.mode;
    });
    const presetTip = infoTip('');
    const updateInfo = () => {
      const p = presets.find((x) => String(x.id) === presetSel.value);
      setTip(presetTip, p ? `将套用预设「${p.name}」（${MODE_LABELS[p.mode] || p.mode}）的参数；批量里每张图共用这套参数。` : '未选预设：每张图使用自身元数据解析出的默认参数（重绘会带入各自的提示词与 LoRA）。');
    };
    presetSel.addEventListener('change', updateInfo);
    updateInfo();
    box.appendChild(h('div', { class: 'refine-preset-row' }, h('span', { text: '模式：' }), modeSel));
    box.appendChild(h('div', { class: 'refine-preset-row' }, h('span', { text: '参数预设：' }), presetSel, presetTip));
    const resultHost = h('div', { class: 'batch-refine-result' });
    const startBtn = h('button', { class: 'button button-primary', text: `开始预检并提交 ${files.length} 张`, on: { click: () => void run() } });
    box.appendChild(h('div', { style: 'display:flex;gap:8px;margin:10px 0 4px;flex-wrap:wrap;' }, startBtn,
      h('button', { class: 'button', text: '查看任务页', on: { click: () => { closeShortcutsModal(); void openRefineTasksPage(); } } })));
    box.appendChild(resultHost);

    async function run() {
      const mode = modeSel.value;
      const preset = presets.find((x) => String(x.id) === presetSel.value);
      if (preset && preset.mode !== mode) { showToast('所选预设与当前模式不一致，请重新选择预设'); return; }
      let params = {};
      if (preset) { try { params = JSON.parse(preset.params_json || '{}'); } catch { params = {}; } }
      const ok = await askConfirm(
        `即将对 ${files.length} 张图片逐张预检并提交「${MODE_LABELS[mode] || mode}」任务${preset ? `（预设：${preset.name}）` : ''}。\n\n只有预检通过的才会进入 ComfyUI 队列；不会修改源图。\n\n是否继续？`,
        '批量细化确认', `开始提交（${files.length}）`);
      if (!ok) return;
      startBtn.disabled = true; startBtn.textContent = '正在逐张预检并提交…';
      clear(resultHost);
      try {
        const res = await batchQueueRefine({ paths: files.map((f) => f.fullpath), mode, params });
        startBtn.textContent = `已提交 ${res.queued}/${res.total}，失败 ${res.failed}`;
        resultHost.appendChild(h('div', { class: 'module-card-meta', style: 'margin-bottom:4px;', text: `完成：入队 ${res.queued} 张，未通过/失败 ${res.failed} 张` }));
        for (const it of res.items || []) {
          resultHost.appendChild(h('div', { class: `batch-refine-row${it.ok ? '' : ' fail'}` },
            h('span', { style: 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', text: it.name || it.path }),
            h('span', { text: it.ok ? `已入队 · 任务 #${it.job_id}` : `未提交：${String(it.error || '失败').slice(0, 160)}` })));
        }
        if (res.queued > 0) showToast(`批量细化已入队 ${res.queued} 张，结果会自动回流图库`);
        void pollJobs();
      } catch (e) {
        startBtn.disabled = false; startBtn.textContent = '重试提交';
        resultHost.appendChild(h('div', { class: 'refine-job-error', text: '批量提交失败：' + errText(e) }));
      }
    }
  }, '关闭', true, '按顺序逐张预检：预检不通过的图不会发送给 ComfyUI，并会列出原因；通过的直接入队，结果按现有流程自动回流图库并记录血缘。绝不改写源图。');
}

function computeTarget(w, h, scale, maxSide) {
  if (!w || !h) return { w: 0, h: 0 };
  let f = Math.min(4, Math.max(1, scale));
  const cap = Math.min(4096, Math.max(16, Math.trunc(maxSide)));
  const maxAfter = Math.max(w, h) * f;
  if (maxAfter > cap) f = cap / Math.max(w, h);
  const r8 = (v) => Math.max(16, Math.round(v / 8) * 8);
  return { w: r8(w * f), h: r8(h * f) };
}

function buildRefineDialog(box, opts, path, presets = []) {
  const m2i = opts.modes.img2img;
  const ups = opts.modes.upscale;
  let mode = m2i.available ? 'img2img' : (ups.available ? 'upscale' : 'img2img');
  let prepared = null;
  let prepareSeq = 0;
  let preparing = false;
  let presetsCache = [...(presets || [])];
  let applyPresetFn = () => {};

  // 顶部状态
  box.appendChild(h('div', { class: 'modal-note', style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;' },
    h('span', { class: `badge ${opts.comfy.online ? 'ok' : 'warn'}`, text: opts.comfy.online ? `ComfyUI 已连接 v${opts.comfy.version || '?'}` : 'ComfyUI 未连接' }),
    h('span', { text: `${opts.comfy.origin}${opts.comfy.remote ? '（非本机地址）' : '（本机）'}` }),
    h('span', { text: `源图 ${opts.width}×${opts.height} · ${(Number(opts.size || 0) / 1024).toFixed(0)} KB · ${opts.name}` })));
  for (const w of (opts.warnings || [])) {
    box.appendChild(h('div', { class: 'modal-note', style: 'background:#fff4d6;color:#8a5a00;margin:4px 0;', text: '⚠ ' + w }));
  }

  // 模式切换
  const tabBar = h('div', { style: 'display:flex;gap:8px;margin:8px 0;flex-wrap:wrap;' });
  function renderTabs() {
    const mk = (key, label, info) => h('button', {
      type: 'button',
      class: `button${mode === key ? ' button-primary' : ''}`,
      disabled: !info.available,
      title: info.available ? '' : info.reason,
      text: info.available ? label : `${label}（不可用：${info.reason}）`,
      on: { click: () => { if (mode === key) return; mode = key; prepared = null; renderTabs(); renderPanel(); renderPreview(); } },
    });
    tabBar.replaceChildren(mk('img2img', '轻量重绘（img2img）', m2i), mk('upscale', '模型放大（upscale）', ups));
  }
  box.appendChild(tabBar);

  const panelHost = h('div');
  box.appendChild(panelHost);

  // 预览 / 操作区
  const previewHost = h('div', { style: 'margin-top:8px;' });
  const preflightBtn = h('button', { class: 'button', text: '预检并预览', on: { click: () => void runPrepare() } });
  const submitBtn = h('button', { class: 'button button-primary', text: '提交细化任务', disabled: true, on: { click: () => void runSubmit() } });
  box.appendChild(h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 2px;' }, preflightBtn, submitBtn));
  box.appendChild(previewHost);

  let getParams = () => ({ mode });

  function makeSelect(options, value, placeholder) {
    const sel = h('select', { class: 'comfy-input' });
    if (placeholder !== undefined) sel.appendChild(h('option', { value: '', text: placeholder }));
    for (const o of (options || [])) sel.appendChild(h('option', { value: o, text: o }));
    sel.value = value ?? '';
    if (value && sel.value !== value) {
      sel.appendChild(h('option', { value, text: value + '（不在当前列表）' }));
      sel.value = value;
    }
    return sel;
  }

  function field(label, input, extra) {
    return h('div', { class: 'form-field', style: 'margin:0;' }, h('span', { class: 'form-label', text: label }), input, extra || null);
  }

  function renderPanel() {
    clear(panelHost);
    prepared = null;
    if (mode === 'img2img') renderImg2Img(); else renderUpscale();
  }

  function renderImg2Img() {
    const d = m2i.defaults || {};
    const ckpt = makeSelect(m2i.checkpoints, d.checkpoint || '', '请选择主模型…');
    const pos = h('textarea', { class: 'comfy-input refine-textarea', rows: 4, value: d.positive || '', placeholder: '正向提示词（已从源图元数据带入，可修改）' });
    const neg = h('textarea', { class: 'comfy-input refine-textarea', rows: 2, value: d.negative || '', placeholder: '负向提示词' });
    const steps = h('input', { class: 'comfy-input', type: 'number', min: 1, max: 150, step: 1, value: String(d.steps ?? 20) });
    const cfg = h('input', { class: 'comfy-input', type: 'number', min: 0, max: 30, step: 0.5, value: String(d.cfg ?? 7) });
    const denoise = h('input', { class: 'comfy-input', type: 'number', min: 0.05, max: 1, step: 0.05, value: String(d.denoise ?? 0.35) });
    const sampler = makeSelect(m2i.samplers, d.sampler_name || '', undefined);
    const scheduler = makeSelect(m2i.schedulers, d.scheduler || '', undefined);
    const seed = h('input', { class: 'comfy-input', type: 'number', min: 0, step: 1, value: String(d.seed ?? 0) });
    const randomSeed = h('input', { type: 'checkbox', checked: d.random_seed !== false });
    const syncSeed = () => { seed.disabled = randomSeed.checked; };
    randomSeed.addEventListener('change', syncSeed);
    syncSeed();
    const useLoras = h('input', { type: 'checkbox', checked: Boolean(d.use_loras) });

    const loraRows = [];
    const loraBox = h('div');
    for (const l of (d.loras || [])) {
      const available = Boolean(l.available);
      const cb = h('input', { type: 'checkbox', checked: Boolean(available && d.use_loras), disabled: !available });
      const w = h('input', { class: 'comfy-input', type: 'number', step: '0.05', min: '-2', max: '2', value: String(l.weight ?? 1), disabled: !available, style: 'width:76px;' });
      loraRows.push({ name: l.name, cb, w, available });
      loraBox.appendChild(h('div', { class: 'refine-lora-row' },
        cb, h('span', { style: 'flex:1;word-break:break-all;', text: l.name + (available ? '' : '（当前 ComfyUI 无此 LoRA，已停用）') }), w));
    }
    const syncLoras = () => {
      for (const r of loraRows) {
        if (!r.available) continue;
        r.cb.disabled = !useLoras.checked;
        r.w.disabled = !useLoras.checked || !r.cb.checked;
      }
    };
    useLoras.addEventListener('change', syncLoras);
    for (const r of loraRows) r.cb.addEventListener('change', syncLoras);
    syncLoras();

    panelHost.appendChild(h('div', { class: 'form-field', style: 'margin-bottom:8px;' }, h('span', { class: 'form-label', text: '主模型 checkpoint' }), ckpt));
    if ((m2i.warnings || []).length) {
      for (const w of m2i.warnings) panelHost.appendChild(h('div', { class: 'refine-target-note', style: 'color:#8a5a00;', text: '⚠ ' + w }));
    }
    panelHost.appendChild(h('div', { class: 'form-field' }, h('span', { class: 'form-label', text: '正向提示词' }), pos));
    panelHost.appendChild(h('div', { class: 'form-field' }, h('span', { class: 'form-label', text: '负向提示词' }), neg));
    panelHost.appendChild(h('div', { class: 'comfy-form-grid' },
      field('重绘幅度 denoise（0.05–1）', denoise),
      field('采样步数 steps', steps),
      field('CFG', cfg),
      field('采样器 sampler', sampler),
      field('调度器 scheduler', scheduler),
      field('种子 seed', seed, h('label', { style: 'font-size:12px;display:flex;flex-direction:row;align-items:center;gap:5px;margin-top:4px;white-space:nowrap;cursor:pointer;' }, randomSeed, '每次随机种子'))));
    if (loraRows.length) {
      panelHost.appendChild(h('div', { style: 'margin:6px 0;' },
        h('label', { class: 'refine-lora-toggle' }, useLoras, '沿用源图 LoRA 组合（可调整权重 / 取消勾选）'),
        loraBox));
    }

    getParams = () => ({
      mode: 'img2img', checkpoint: ckpt.value, positive: pos.value, negative: neg.value,
      steps: toInt(steps.value, 20), cfg: toFloat(cfg.value, 7),
      denoise: Math.round(toFloat(denoise.value, 0.35) * 100) / 100,
      sampler_name: sampler.value, scheduler: scheduler.value,
      seed: toInt(seed.value, 0), random_seed: randomSeed.checked,
      use_loras: useLoras.checked,
      loras: useLoras.checked ? loraRows.filter((r) => r.available && r.cb.checked).map((r) => ({ name: r.name, weight: toFloat(r.w.value, 1) })) : [],
    });
    applyPresetFn = (p) => {
      if (!p || typeof p !== 'object') return;
      const hasOpt = (sel, v) => Array.from(sel.options).some((o) => o.value === v);
      if (typeof p.checkpoint === 'string' && hasOpt(ckpt, p.checkpoint)) ckpt.value = p.checkpoint;
      if (typeof p.positive === 'string') pos.value = p.positive;
      if (typeof p.negative === 'string') neg.value = p.negative;
      if (p.steps != null) steps.value = String(toInt(p.steps, 20));
      if (p.cfg != null) cfg.value = String(toFloat(p.cfg, 7));
      if (p.denoise != null) denoise.value = String(toFloat(p.denoise, 0.35));
      if (typeof p.sampler_name === 'string' && hasOpt(sampler, p.sampler_name)) sampler.value = p.sampler_name;
      if (typeof p.scheduler === 'string' && hasOpt(scheduler, p.scheduler)) scheduler.value = p.scheduler;
      if (p.seed != null) seed.value = String(toInt(p.seed, 0));
      if (p.random_seed !== undefined) { randomSeed.checked = Boolean(p.random_seed); syncSeed(); }
      if (p.use_loras !== undefined) { useLoras.checked = Boolean(p.use_loras); syncLoras(); }
      if (Array.isArray(p.loras) && p.loras.length) {
        useLoras.checked = true; syncLoras();
        for (const item of p.loras) {
          const row = loraRows.find((r) => r.name === item.name);
          if (row && row.available) { row.cb.checked = true; if (item.weight != null) row.w.value = String(toFloat(item.weight, 1)); }
        }
        syncLoras();
      }
      prepared = null;
      renderPreview();
    };
  }

  function renderUpscale() {
    const d = ups.defaults || {};
    const model = makeSelect(ups.models, d.upscale_model || '', (ups.models || []).length ? undefined : '（无可用放大模型）');
    const scale = h('input', { class: 'comfy-input', type: 'number', min: 1, max: 4, step: 0.5, value: String(d.scale ?? 2) });
    const maxSide = h('input', { class: 'comfy-input', type: 'number', min: 256, max: 4096, step: 64, value: String(d.max_side ?? 1536) });
    const method = makeSelect(ups.methods, d.upscale_method || '', undefined);
    const targetNote = h('div', { class: 'refine-target-note' });
    const updateTarget = () => {
      const t = computeTarget(opts.width, opts.height, toFloat(scale.value, 2), toInt(maxSide.value, 1536));
      targetNote.textContent = `目标尺寸：${opts.width}×${opts.height} → ${t.w}×${t.h}`
        + (t.w === opts.width && t.h === opts.height ? '（与源图相同：受长边上限限制不会实际放大，可提高上限或倍数）' : '');
    };
    scale.addEventListener('input', updateTarget);
    maxSide.addEventListener('input', updateTarget);
    updateTarget();

    panelHost.appendChild(h('div', { class: 'form-field', style: 'margin-bottom:8px;' }, h('span', { class: 'form-label', text: '放大模型 UpscaleModelLoader' }), model));
    panelHost.appendChild(h('div', { class: 'comfy-form-grid' },
      field('放大倍数 scale（1–4）', scale),
      field('输出长边上限 max_side（256–4096）', maxSide),
      field('缩放方式 upscale_method', method)));
    panelHost.appendChild(targetNote);

    getParams = () => ({
      mode: 'upscale', upscale_model: model.value,
      scale: toFloat(scale.value, 2), max_side: toInt(maxSide.value, 1536), upscale_method: method.value,
    });
    applyPresetFn = (p) => {
      if (!p || typeof p !== 'object') return;
      const hasOpt = (sel, v) => Array.from(sel.options).some((o) => o.value === v);
      if (typeof p.upscale_model === 'string' && hasOpt(model, p.upscale_model)) model.value = p.upscale_model;
      if (p.scale != null) scale.value = String(toFloat(p.scale, 2));
      if (p.max_side != null) maxSide.value = String(toInt(p.max_side, 1536));
      if (typeof p.upscale_method === 'string' && hasOpt(method, p.upscale_method)) method.value = p.upscale_method;
      updateTarget();
      prepared = null;
      renderPreview();
    };
  }

  function renderPreview() {
    clear(previewHost);
    submitBtn.disabled = true;
    if (!prepared) return;
    const pf = prepared.preflight || {};
    previewHost.appendChild(h('div', { class: 'modal-note', style: 'margin:6px 0;' },
      h('span', { class: `badge ${pf.ok ? 'ok' : 'warn'}`, text: pf.ok ? '预检通过' : '预检未通过（已禁止提交）' }),
      h('span', { style: 'margin-left:8px;', text: `${prepared.mode_label} · 目标 ${prepared.target_width}×${prepared.target_height} · ${prepared.params_summary}` })));
    if ((pf.issues || []).length) {
      previewHost.appendChild(h('div', { class: 'refine-job-error' }, '阻断问题：',
        h('ul', { class: 'refine-issues' }, (pf.issues || []).map((s) => h('li', { text: s })))));
    }
    for (const w of (pf.warnings || [])) {
      previewHost.appendChild(h('div', { class: 'refine-target-note', style: 'color:#8a5a00;', text: '⚠ ' + w }));
    }
    previewHost.appendChild(h('div', { class: 'refine-target-note', text: `已检查节点（${(pf.checked_nodes || []).length}）：${(pf.checked_nodes || []).join('、') || '—'}` }));
    submitBtn.disabled = !pf.ok;
  }

  async function runPrepare() {
    if (preparing) return;
    preparing = true;
    prepared = null;
    renderPreview();
    const seq = ++prepareSeq;
    preflightBtn.disabled = true;
    preflightBtn.textContent = '正在预检…';
    try {
      const res = await prepareRefine({ path, mode, params: getParams() });
      if (seq !== prepareSeq) return;
      prepared = res;
      renderPreview();
    } catch (e) {
      if (seq !== prepareSeq) return;
      prepared = null;
      renderPreview();
      previewHost.appendChild(h('div', { class: 'refine-job-error', text: '准备失败：' + errText(e) }));
    } finally {
      preflightBtn.disabled = false;
      preflightBtn.textContent = '预检并预览';
      if (seq === prepareSeq) preparing = false;
    }
  }

  async function runSubmit() {
    if (!prepared || !prepared.preflight?.ok) return;
    const remoteLine = prepared.remote
      ? `\n\n⚠ 注意：当前 ComfyUI 地址（${prepared.origin}）不是本机，提交时会把源图「${opts.name}」上传到该地址。`
      : '';
    const ok = await askConfirm(
      `即将向 ComfyUI 提交 1 个细化任务。\n\n源图：${opts.name}\n模式：${prepared.mode_label}\n参数：${prepared.params_summary}\n目标尺寸：${prepared.target_width}×${prepared.target_height}${remoteLine}\n\n是否确认提交？`,
      prepared.remote ? '确认上传源图并提交' : '确认提交细化任务', '确认提交');
    if (!ok) return;
    submitBtn.disabled = true;
    submitBtn.textContent = '正在提交…';
    try {
      const res = await queueRefine({ path, mode, params: getParams() });
      showToast(`已提交细化任务 #${res.job_id}（排队中）`);
      closeShortcutsModal();
      void pollJobs();
    } catch (e) {
      clear(previewHost);
      previewHost.appendChild(h('div', { class: 'refine-job-error', text: '提交被拒绝或失败：' + errText(e) }));
    } finally {
      submitBtn.textContent = '提交细化任务';
      submitBtn.disabled = !(prepared && prepared.preflight?.ok);
    }
  }

  // 参数预设行：套用 / 保存当前参数为预设 / 删除
  const presetSel = h('select', { class: 'comfy-input', id: 'refinePresetSelect', style: 'max-width:260px;' });
  let deletePresetBtn = null;
  const updatePresetState = () => { if (deletePresetBtn) deletePresetBtn.disabled = !presetSel.value; };
  const rebuildPresetOptions = (selectedId = '') => {
    clear(presetSel);
    presetSel.appendChild(h('option', { value: '', text: '选择细化预设…' }));
    for (const p of presetsCache) presetSel.appendChild(h('option', { value: String(p.id), text: `[${MODE_LABELS[p.mode] || p.mode}] ${p.name}` }));
    presetSel.value = selectedId;
    updatePresetState();
  };
  rebuildPresetOptions();
  const applySelectedPreset = () => {
    updatePresetState();
    const p = presetsCache.find((x) => String(x.id) === presetSel.value);
    if (!p) return;
    if (p.mode !== mode) {
      const info = p.mode === 'img2img' ? m2i : ups;
      if (!info.available) { showToast(`该预设为${MODE_LABELS[p.mode] || p.mode}，当前不可用：${info.reason || '缺少节点或模型'}`); return; }
      mode = p.mode; prepared = null; renderTabs(); renderPanel();
    }
    let params = {};
    try { params = JSON.parse(p.params_json || '{}'); } catch { params = {}; }
    applyPresetFn(params);
    showToast(`已套用预设「${p.name}」，可继续微调后预检`);
  };
  presetSel.addEventListener('change', applySelectedPreset);
  const presetRow = h('div', { class: 'refine-preset-row' },
    h('span', { class: 'form-label', style: 'margin:0;', text: '参数预设' }), presetSel,
    h('button', { class: 'button', text: '存为预设', title: '把当前模式的参数保存为预设', on: { click: async () => {
      const vals = await showFormModal({
        title: `保存${MODE_LABELS[mode] || mode}预设`,
        fields: [{ name: 'name', label: '预设名称', value: `${MODE_LABELS[mode] || mode} 预设` }],
        validate: (v) => (v.name.trim() ? '' : '预设名称不能为空'),
      });
      if (!vals) return;
      try {
        const res = await saveRefinePreset({ name: vals.name.trim(), mode, params: getParams() });
        presetsCache = res.presets || presetsCache;
        rebuildPresetOptions(String(res.id || ''));
        showToast(`预设「${vals.name.trim()}」已保存`);
      } catch (e) { showToast('保存预设失败：' + errText(e)); }
    } } }),
    h('button', { class: 'button', text: '删除预设', title: '删除当前选中的预设（只删保存的参数，不影响图片和任务）', on: { click: async () => {
      const p = presetsCache.find((x) => String(x.id) === presetSel.value);
      if (!p) { showToast('请先在下拉框选择一个预设'); return; }
      if (!await askConfirm(`删除预设「${p.name}」？（只删除保存的参数，不影响图片和任务）`, '删除细化预设', '删除')) return;
      try {
        const res = await deleteRefinePreset(p.id);
        presetsCache = res.presets || presetsCache.filter((x) => x.id !== p.id);
        rebuildPresetOptions('');
        showToast('预设已删除');
      } catch (e) { showToast('删除预设失败：' + errText(e)); }
    } } }));
  deletePresetBtn = presetRow.querySelectorAll('button')[1];
  updatePresetState();
  box.insertBefore(presetRow, panelHost);

  // 参数被修改后，旧的预检结果即失效，需要重新预检
  const invalidate = () => { if (prepared) { prepared = null; renderPreview(); } };
  panelHost.addEventListener('input', invalidate);
  panelHost.addEventListener('change', invalidate);

  renderTabs();
  renderPanel();
  renderPreview();
}

// ---------------------------------------------------------------------------
// 灯箱血缘区：细化自 / 细化结果 / 迭代链
// ---------------------------------------------------------------------------
export async function refreshLightboxLineage(path) {
  const host = elements.lbLineage;
  if (!host) return;
  const myToken = ++lineageToken;
  host.hidden = true;
  clear(host);
  if (!path) return;
  let data = null;
  try { data = await getRefineLineage(path); } catch { return; }
  if (myToken !== lineageToken) return;

  const children = data.children || [];
  if (!data.parent && !children.length) return;

  const itemNode = (entry) => {
    if (!entry.exists) {
      return h('span', { style: 'opacity:.65;', text: `${entry.name}（文件已移除）` });
    }
    return h('button', {
      type: 'button', class: 'lineage-link', title: entry.path,
      text: `${entry.name}${entry.mode_label ? ' · ' + entry.mode_label : ''}`,
      on: { click: () => void openByPath(entry.path) },
    });
  };

  if (data.parent) {
    const p = data.parent;
    host.appendChild(h('div', null,
      h('span', { class: 'lineage-title', text: '细化自：' }), itemNode(p),
      p.params_summary ? h('span', { style: 'color:var(--muted);', text: `　${p.params_summary}` }) : null));
  }
  for (const c of children) {
    const row = h('div', { class: 'lineage-child' });
    if (c.exists) {
      row.appendChild(h('button', {
        type: 'button', class: 'lineage-thumb-btn', title: '打开细化结果',
        on: { click: () => void openByPath(c.path) },
      }, h('img', {
        src: `${API_BASE}/image-thumbnail?path=${encodeURIComponent(c.path)}&size=96x96&t=${c.created_at || ''}`,
        alt: c.name, loading: 'lazy',
      })));
    }
    row.appendChild(h('div', { style: 'flex:1;min-width:0;' },
      h('div', null, itemNode(c)),
      h('div', { style: 'color:var(--muted);', text: `${c.mode_label || ''}${c.params_summary ? ' · ' + c.params_summary : ''}` })));
    host.appendChild(row);
  }
  if (children.length) {
    host.appendChild(h('div', { style: 'margin-top:2px;' },
      h('span', { class: 'lineage-title', text: `细化结果（${children.length}）：` }), '点击缩略图或名称打开'));
  }

  const chain = data.chain || [];
  if (chain.length > 2) {
    const chainRow = h('div', { style: 'margin-top:4px;' }, h('span', { class: 'lineage-title', text: '迭代链：' }));
    chain.forEach((c, i) => {
      if (i > 0) chainRow.appendChild(document.createTextNode(' → '));
      const isCur = String(c.path).toLowerCase() === String(path).toLowerCase();
      if (isCur) chainRow.appendChild(h('strong', { text: c.name }));
      else chainRow.appendChild(itemNode(c));
    });
    host.appendChild(chainRow);
  }
  host.hidden = false;
}