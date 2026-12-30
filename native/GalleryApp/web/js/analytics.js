import { getAnalytics, getModelHealth } from './api.js';
import { h, clear, infoTip } from './dom.js';
import { elements, STATUS_META } from './view.js';

const STATUS_COLORS = { 1: '#1f9d55', 2: '#d64545', 3: '#2b7de9' };
const RATING_COLORS = {
  5: '#c88419',
  4: '#d99a2b',
  3: '#e5b454',
  2: '#efcd85',
  1: '#f4dfb4',
  0: 'var(--panel-2)',
};

let hooks = {
  onFilterTag: () => {},
  onFilterLora: () => {},
  onFilterStatus: () => {},
  onFilterRating: () => {},
  onFilterDate: () => {},
  onOpenAll: () => {},
  onOpenSettings: () => {},
};

export function initAnalyticsModule(outerHooks) {
  hooks = { ...hooks, ...outerHooks };
}

export async function loadAnalyticsView() {
  const host = elements.analyticsView;
  if (!host) return;
  clear(host);
  host.appendChild(h('div', { class: 'module-toolbar' }, h('span', { text: '正在统计图库数据…', style: 'color:var(--muted);' })));
  try {
    const data = await getAnalytics();
    renderAnalytics(host, data);
  } catch (e) {
    clear(host);
    host.appendChild(h('div', { class: 'empty-panel', text: '统计加载失败：' + e.message }));
  }
}

function renderAnalytics(host, a) {
  clear(host);

  const total = Number(a.total_images || 0);
  const ratingMap = new Map((a.rating_dist || []).map((x) => [ratingValue(x.label), Number(x.count || 0)]));
  const statusMap = new Map((a.status_dist || []).map((x) => [Number(x.id), Number(x.count || 0)]));
  const highRated = (ratingMap.get(4) || 0) + (ratingMap.get(5) || 0);
  const highPct = percent(highRated, total);
  const pending = statusMap.get(3) || 0;

  host.appendChild(h('div', { class: 'sticky-ops' }, renderHeader()));
  host.appendChild(h('div', { class: 'kpi-grid' },
    kpiCard({ value: String(total), label: 'PNG 总数', sub: '点击查看全部图片', click: () => hooks.onOpenAll() }),
    kpiCard({ value: String(a.total_gb ?? 0), unit: 'GB', label: '占用空间', sub: '当前索引原图大小' }),
    kpiCard({ value: String(a.avg_mp ?? 0), unit: 'MP', label: '平均像素', sub: '按宽 × 高计算' }),
    kpiCard({
      value: String(pending),
      label: '待精修',
      sub: `4–5 星高分图 ${highRated} 张 · 占 ${highPct}%`,
      accent: true,
      click: pending > 0 ? () => hooks.onFilterStatus(3) : null,
    })));

  const grid = h('div', { class: 'analytics-grid' });
  grid.appendChild(trendCard(a.daily || []));
  grid.appendChild(compositionCard(total, ratingMap, statusMap));
  grid.appendChild(rankCard('主模型 Top 12', a.model_top || [], total, (it) => hooks.onFilterTag('Model', it.name), '按图片元数据中的模型标签统计；点击一行可筛选使用该模型的图片。'));
  grid.appendChild(rankCard('LoRA Top 12', a.lora_top || [], total, (it) => hooks.onFilterLora(it.name), '按图片引用的 LoRA 标签统计；一张图可引用多个 LoRA，点击一行查看对应图片。'));
  grid.appendChild(rankCard('采样器 Top 12', a.sampler_top || [], total, (it) => hooks.onFilterTag('Sampler', it.name), '按生成参数中的采样器统计；点击一行可筛选使用该采样器的图片。'));
  grid.appendChild(healthCard());
  host.appendChild(grid);

  host.appendChild(h('div', { class: 'analytics-footer' },
    h('span', { text: `已绑定 ${Number(a.bound_dirs || 0)} 个扫描目录` }),
    infoTip('这里只统计你主动绑定的图片目录；由绘匣自动管理的 refined 细化结果目录会参与图库检索，但不在设置的普通扫描目录列表中重复显示。'),
    h('button', { type: 'button', class: 'button', text: '管理目录', on: { click: () => hooks.onOpenSettings() } })));
}

function renderHeader() {
  return h('div', { class: 'analytics-head' },
    h('div', {},
      h('h2', { text: '使用统计' }),
      h('p', { class: 'analytics-sub', text: '按当前已索引图片汇总，点击图表条目可直接跳到对应图库结果。' })),
    h('button', { type: 'button', class: 'button analytics-refresh', text: '刷新统计', on: { click: () => void loadAnalyticsView() } }));
}

function kpiCard({ value, unit = '', label, sub = '', accent = false, click = null }) {
  const inner = [
    h('div', { class: 'kpi-value' }, value, unit ? h('span', { class: 'kpi-unit', text: unit }) : null),
    h('div', { class: 'kpi-label', text: label }),
    sub ? h('div', { class: 'kpi-sub', text: sub }) : null,
  ];
  const cls = `kpi-card${accent ? ' is-accent' : ''}${click ? ' is-clickable' : ''}`;
  if (click) return h('button', { type: 'button', class: cls, on: { click } }, ...inner);
  return h('div', { class: cls }, ...inner);
}

function trendCard(daily) {
  const card = h('section', { class: 'analytics-panel span-7' },
    panelHead('近期出图趋势', '按图片生成日期统计最近 14 个自然日；没有日期的图片不计入。点击有图片的日期可筛选当天结果。'));

  const items = daily.slice(-14);
  if (!items.length) {
    card.appendChild(h('div', { class: 'analytics-empty', text: '暂无日期数据' }));
    return card;
  }

  const max = Math.max(1, ...items.map((x) => Number(x.count || 0)));
  const chart = h('div', { class: 'trend-chart' });
  const peak = items.reduce((best, x) => (Number(x.count || 0) > Number(best?.count || 0) ? x : best), items[0]);

  for (const it of items) {
    const count = Number(it.count || 0);
    const date = String(it.date || '');
    const barHeight = count > 0 ? Math.max(8, Math.round(count / max * 100)) : 2;
    const classes = ['trend-col'];
    if (count > 0) classes.push('has-data');
    if (it === peak && count > 0) classes.push('is-peak');

    const col = h(count > 0 ? 'button' : 'div', {
      type: count > 0 ? 'button' : null,
      class: classes.join(' '),
      title: count > 0 ? `${date}：${count} 张（点击筛选当天）` : `${date}：0 张`,
      'aria-label': `${date}：${count} 张`,
      disabled: count === 0,
      on: count > 0 ? { click: () => hooks.onFilterDate(date) } : null,
    },
      h('span', { class: 'trend-bars' }, h('span', { class: 'trend-bar', style: `height:${barHeight}%;` })),
      h('span', { class: 'trend-date', text: date.slice(5).replace('-', '/') }));
    chart.appendChild(col);
  }
  card.appendChild(chart);
  return card;
}

function compositionCard(total, ratingMap, statusMap) {
  const card = h('section', { class: 'analytics-panel span-5' },
    panelHead('评分与状态', '评分按全部图片统计；工作流状态只统计已标记为精选、淘汰或待精修的图片。点击图例可直接筛选。'));

  const ratingRows = [5, 4, 3, 2, 1, 0].map((rating) => ({
    key: rating,
    label: rating === 0 ? '未评分' : `${rating} 星`,
    count: ratingMap.get(rating) || 0,
    color: RATING_COLORS[rating],
    click: () => hooks.onFilterRating(rating),
  }));

  card.appendChild(h('div', { class: 'comp-block' },
    h('div', { class: 'comp-title' }, h('span', { text: '评分构成' }), h('span', { text: `${total} 张` })),
    stackedBar(ratingRows, total),
    legend(ratingRows, total)));

  const statusRows = STATUS_META.filter((x) => x.id > 0).map((s) => ({
    key: s.id,
    label: s.label,
    count: statusMap.get(s.id) || 0,
    color: STATUS_COLORS[s.id] || 'var(--muted)',
    click: () => hooks.onFilterStatus(s.id),
  }));
  const markedTotal = statusRows.reduce((sum, x) => sum + x.count, 0);

  card.appendChild(h('div', { class: 'comp-block' },
    h('div', { class: 'comp-title' },
      h('span', { text: '工作流状态' }),
      h('span', { text: markedTotal ? `${markedTotal} 张已标记` : '尚未标记' })),
    markedTotal ? stackedBar(statusRows, markedTotal) : h('div', { class: 'analytics-empty compact', text: '还没有精选、淘汰或待精修标记' }),
    legend(statusRows, markedTotal)));

  return card;
}

function stackedBar(rows, denominator) {
  const bar = h('div', { class: 'seg-bar', role: 'img', 'aria-label': '构成比例条' });
  for (const row of rows) {
    const width = percent(row.count, denominator);
    if (width <= 0) continue;
    bar.appendChild(h('span', {
      class: 'seg',
      style: `width:${width}%;background:${row.color};`,
      title: `${row.label}：${row.count} 张（${width}%）`,
    }));
  }
  return bar;
}

function legend(rows, denominator) {
  const host = h('div', { class: 'legend' });
  for (const row of rows) {
    const pct = percent(row.count, denominator);
    host.appendChild(h('button', {
      type: 'button',
      class: 'legend-row',
      disabled: row.count === 0,
      title: row.count > 0 ? `${row.label}：${row.count} 张（点击筛选）` : `${row.label}：0 张`,
      on: { click: row.click },
    },
      h('span', { class: 'legend-dot', style: `background:${row.color};` }),
      h('span', { class: 'legend-name', text: row.label }),
      h('span', { class: 'legend-count', text: String(row.count) }),
      h('span', { class: 'legend-pct', text: `${pct}%` })));
  }
  return host;
}

function rankCard(title, items, total, onClick, tip) {
  const card = h('section', { class: 'analytics-panel span-4 rank-card' }, panelHead(title, tip));
  if (!items.length) {
    card.appendChild(h('div', { class: 'analytics-empty', text: '暂无数据' }));
    return card;
  }

  const max = Math.max(1, ...items.map((x) => Number(x.count || 0)));
  const list = h('div', { class: 'rank-list' });
  items.slice(0, 12).forEach((it, index) => {
    const count = Number(it.count || 0);
    const width = Math.max(4, Math.round(count / max * 100));
    list.appendChild(h('button', {
      type: 'button',
      class: `rank-row${index < 3 ? ' is-top' : ''}`,
      title: `${it.name}：${count} 张（点击筛选）`,
      on: { click: () => onClick(it) },
    },
      h('span', { class: 'rank-index', text: String(index + 1) }),
      h('span', { class: 'rank-name', text: String(it.name || '未命名') }),
      h('span', { class: 'rank-meter' }, h('i', { style: `width:${width}%;` })),
      h('span', { class: 'rank-count', text: String(count) }),
      h('span', { class: 'rank-pct', text: `${percent(count, total)}%` })));
  });
  card.appendChild(list);
  return card;
}

function healthCard() {
  let open = false;
  const pill = h('span', { class: 'badge', text: '未检查' });
  const body = h('div', { class: 'health-body', hidden: true });
  const chevron = h('span', { class: 'health-chevron', text: '⌄' });

  const setOpen = (value) => {
    open = value;
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  };

  const toggle = h('button', {
    type: 'button',
    class: 'health-toggle',
    'aria-expanded': 'false',
    on: { click: () => setOpen(!open) },
  },
    h('span', { class: 'health-title', text: 'ComfyUI 模型 / LoRA 健康检查' }),
    pill,
    chevron);

  const card = h('section', { class: 'analytics-panel span-12 health-panel' },
    h('div', { class: 'health-head' },
      toggle,
      infoTip('对照当前 ComfyUI 的 /object_info 检查图库引用的模型与 LoRA 是否存在；只提示，不自动下载、不改 ComfyUI 配置。')),
    body);

  const renderInitial = () => {
    clear(body);
    const btn = h('button', { type: 'button', class: 'button button-primary', text: '开始检查' });
    const out = h('div');
    btn.addEventListener('click', () => {
      setOpen(true);
      void run(btn, out);
    });
    body.appendChild(h('div', { class: 'health-actions' }, btn));
    body.appendChild(out);
  };

  const run = async (btn, out) => {
    btn.disabled = true;
    btn.textContent = '正在检查…';
    clear(out);
    try {
      const r = await getModelHealth();
      if (!r.online) {
        pill.className = 'badge warn';
        pill.textContent = '未连接';
        out.appendChild(h('div', { class: 'health-summary', text: '无法检查：' + (r.error || 'ComfyUI 未连接') }));
        return;
      }

      const missingModels = (r.models || []).filter((x) => x.missing);
      const missingLoras = (r.loras || []).filter((x) => x.missing);
      const totalMissing = missingModels.length + missingLoras.length;

      pill.className = `badge ${totalMissing ? 'warn' : 'ok'}`;
      pill.textContent = totalMissing ? `${totalMissing} 项缺失` : '全部可用';
      out.appendChild(h('div', { class: 'health-summary' },
        h('strong', { text: totalMissing ? `发现 ${totalMissing} 项缺失。` : '图库引用项均可在当前 ComfyUI 中找到。' }),
        h('span', {
          text: ` 模型 ${(r.models || []).length} 个 / LoRA ${(r.loras || []).length} 个；当前可用模型 ${r.available_models ?? 0} 个、LoRA ${r.available_loras ?? 0} 个。${r.origin || ''}`,
        })));

      const renderList = (title, items, onClick) => {
        if (!items.length) return;
        out.appendChild(h('div', { class: 'health-list-title', text: title }));
        const list = h('div', { class: 'health-missing-list' });
        for (const it of items.slice(0, 60)) {
          list.appendChild(h('button', {
            type: 'button',
            class: 'health-row',
            title: '点击查看使用该文件的图片',
            on: { click: () => onClick(it.name) },
          },
            h('span', { class: 'badge warn', text: '缺失' }),
            h('span', { class: 'health-name', text: it.name }),
            h('span', { class: 'health-count', text: `${it.count} 张` })));
        }
        out.appendChild(list);
      };

      renderList('缺失模型（点击筛选使用图片）', missingModels, (name) => hooks.onFilterTag('Model', name));
      renderList('缺失 LoRA（点击筛选使用图片）', missingLoras, (name) => hooks.onFilterLora(name));

      if (totalMissing) {
        out.appendChild(h('div', { class: 'health-tip' },
          h('span', { text: '可补文件或核对文件名；绘匣不会自动下载或修改 ComfyUI 文件。' }),
          infoTip('把缺失文件补到 ComfyUI 对应模型/LoRA 目录，或确认文件名与图片元数据记录一致。')));
      }
      setOpen(true);
    } catch (e) {
      pill.className = 'badge warn';
      pill.textContent = '检查失败';
      out.appendChild(h('div', { class: 'health-summary', text: '检查失败：' + e.message }));
    } finally {
      btn.disabled = false;
      btn.textContent = '重新检查';
    }
  };

  renderInitial();
  return card;
}

function panelHead(title, tip) {
  return h('div', { class: 'panel-head' },
    h('h3', { text: title }),
    tip ? infoTip(tip) : null);
}

function ratingValue(label) {
  const match = String(label || '').match(/\d+/);
  return match ? Number(match[0]) : 0;
}

function percent(count, total) {
  const n = Number(count || 0);
  const d = Number(total || 0);
  if (n <= 0 || d <= 0) return 0;
  return Math.round(n / d * 100);
}
