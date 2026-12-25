import { getAnalytics } from './api.js';
import { h, clear } from './dom.js';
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
