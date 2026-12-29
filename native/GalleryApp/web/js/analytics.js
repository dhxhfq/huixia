import { getAnalytics, getModelHealth } from './api.js';
import { h, clear, infoTip } from './dom.js';
import { elements, showToast } from './view.js';
import { state } from './state.js';

let hooks = { onFilterTag: () => {}, onFilterLora: () => {} };

export function initAnalyticsModule(outerHooks) {
  hooks = { ...hooks, ...outerHooks };
}

export async function loadAnalyticsView() {
  const host = elements.analyticsView;
  if (!host) return;
  clear(host);
  host.appendChild(h('div', { class: 'module-toolbar' }, h('span', { text: '正在统计图库数据…', style: 'color:var(--muted);' })));
  try {
    const a = await getAnalytics();
    renderAnalytics(host, a);
  } catch (e) {
    clear(host);
    host.appendChild(h('div', { class: 'empty-panel', text: '统计加载失败：' + e.message }));
  }
}

function renderAnalytics(host, a) {
  clear(host);
  const fav4 = (a.rating_dist || []).find((x) => x.label.startsWith('4'))?.count || 0;
  const fav5 = (a.rating_dist || []).find((x) => x.label.startsWith('5'))?.count || 0;
  const highRated = Number(fav4) + Number(fav5);
  const highPct = Math.round(highRated / Math.max(1, Number(a.total_images || 1)) * 100);

  host.appendChild(h('div', { class: 'stat-cards' },
    statCard(String(a.total_images ?? 0), '当前索引 PNG 总数'),
    statCard(`${a.total_gb ?? 0} GB`, '图片占用空间'),
    statCard(`${a.avg_mp ?? 0} MP`, '平均像素规模'),
    statCard(String(highRated), `4–5 星高分图（占 ${highPct}%）`),
    statCard(String(a.bound_dirs ?? 0), '已绑定扫描目录数')));
  host.appendChild(h('div', { class: 'module-toolbar', style: 'justify-content:flex-end;margin-top:-8px;' },
    h('button', { class: 'button', text: '↻ 刷新统计', on: { click: () => void loadAnalyticsView() } })));

  const cols = h('div', { class: 'stat-columns' });
  cols.appendChild(barCard('主模型使用 Top 12（点击筛选）', a.model_top || [], (it) => hooks.onFilterTag('Model', it.name)));
  cols.appendChild(barCard('LoRA 使用 Top 12（点击查看图片）', a.lora_top || [], (it) => hooks.onFilterLora(it.name)));
  cols.appendChild(barCard('采样器使用 Top 12（点击筛选）', a.sampler_top || [], (it) => hooks.onFilterTag('Sampler', it.name)));
  cols.appendChild(barCard('星标评分分布', a.rating_dist || [], null, 'label'));
  cols.appendChild(barCard('工作流状态分布', a.status_dist || [], null, 'label'));
  cols.appendChild(barCard('近期出图日期分布（按文件修改日）', [...(a.daily || [])].reverse(), null, 'date', true));
  host.appendChild(cols);
  host.appendChild(buildHealthCard());
}

function buildHealthCard() {
  const card = h('div', { class: 'bar-card', style: 'margin-top:14px;' },
    h('div', { style: 'display:flex;align-items:center;gap:6px;' },
      h('h3', { style: 'margin:0;', text: '模型 / LoRA 健康检查（对照当前 ComfyUI）' }),
      infoTip('检查图库里用到的模型与 LoRA 在当前 ComfyUI 中是否都存在，列出缺失项和对应图片数；只提示，不自动下载、不改 ComfyUI 配置。')));
  const out = h('div');
  const btn = h('button', { class: 'button button-primary', style: 'margin-top:8px;', text: '开始检查' });
  card.appendChild(h('div', { style: 'margin-bottom:8px;' }, btn));
  card.appendChild(out);

  const run = async () => {
    btn.disabled = true; btn.textContent = '正在检查…';
    clear(out);
    try {
      const r = await getModelHealth();
      if (!r.online) { out.appendChild(h('div', { class: 'module-card-meta', text: '无法检查：' + (r.error || 'ComfyUI 未连接') })); return; }
      const missingModels = (r.models || []).filter((x) => x.missing);
      const missingLoras = (r.loras || []).filter((x) => x.missing);
      const totalMissing = missingModels.length + missingLoras.length;
      out.appendChild(h('div', { style: 'margin-bottom:6px;' },
        h('span', { class: `badge ${totalMissing ? 'warn' : 'ok'}`, text: totalMissing ? `发现 ${totalMissing} 项缺失` : '全部可用' }),
        h('span', { class: 'module-card-meta', style: 'margin-left:8px;', text: `图库引用模型 ${(r.models || []).length} 个 / LoRA ${(r.loras || []).length} 个 · 当前 ComfyUI 可用模型 ${r.available_models ?? 0} 个 / LoRA ${r.available_loras ?? 0} 个 · ${r.origin || ''}` })));
      if (!totalMissing) { out.appendChild(h('div', { class: 'module-card-meta', text: '图库中引用的模型与 LoRA 在当前 ComfyUI 中都能找到。' })); return; }
      const renderList = (title, items, onClick) => {
        if (!items.length) return;
        out.appendChild(h('div', { class: 'module-card-meta', style: 'margin:6px 0 2px;font-weight:600;', text: title }));
        for (const it of items.slice(0, 60)) {
          out.appendChild(h('div', {
            class: 'bar-row', style: 'cursor:pointer;', title: '点击查看使用该模型的图片',
            on: { click: () => onClick(it.name) },
          },
            h('span', { class: 'badge warn', text: '缺失' }),
            h('div', { class: 'bar-label', style: 'margin-left:6px;', text: it.name }),
            h('span', { text: `${it.count} 张` })));
        }
      };
      renderList('缺失的模型（点击筛选使用图片）', missingModels, (n) => hooks.onFilterTag('Model', n));
      renderList('缺失的 LoRA（点击筛选使用图片）', missingLoras, (n) => hooks.onFilterLora(n));
      out.appendChild(h('div', { class: 'module-card-meta', style: 'margin-top:6px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;' },
        h('span', { text: '可按上方缺失项补文件或核对文件名' }),
        infoTip('处理建议：把缺失文件补到 ComfyUI 对应模型/LoRA 目录，或确认文件名与元数据记录一致；绘匣不会自动下载或改动你的文件。')));
    } catch (e) {
      out.appendChild(h('div', { class: 'module-card-meta', text: '检查失败：' + e.message }));
    } finally { btn.disabled = false; btn.textContent = '重新检查'; }
  };
  btn.addEventListener('click', () => void run());
  return card;
}

function statCard(value, label) {
  return h('div', { class: 'stat-card' }, h('div', { class: 'stat-card-value', text: value }), h('div', { class: 'stat-card-label', text: label }));
}

function barCard(title, items, onClick, labelKey = 'name', hideZero = false) {
  const card = h('div', { class: 'bar-card' }, h('h3', { text: title }));
  const max = Math.max(1, ...items.map((x) => Number(x.count || 0)));
  const visible = hideZero ? items : items;
  if (!visible.length) { card.appendChild(h('div', { class: 'module-card-meta', text: '暂无数据' })); return card; }
  for (const it of visible) {
    const cnt = Number(it.count || 0);
    const label = String(it[labelKey] ?? '');
    const row = h('div', {
      class: 'bar-row', style: onClick ? 'cursor:pointer;' : '',
      title: onClick ? `${label}：${cnt} 张（点击筛选）` : `${label}：${cnt}`,
      on: { click: () => { if (onClick && cnt > 0) onClick(it); } },
    },
      h('div', { class: 'bar-label', text: label }),
      h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: `width:${Math.max(1, Math.round(cnt / max * 100))}%;` })),
      h('span', { text: String(cnt) }));
    card.appendChild(row);
  }
  return card;
}
