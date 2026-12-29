// 安全 DOM 构建器：文本一律走 textContent，杜绝把用户输入或文件名拼进 innerHTML 引发 XSS。
export function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'dataset') {
        for (const [dk, dv] of Object.entries(v)) if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
      } else if (k === 'on') {
        for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      } else if (k in el && ['value', 'checked', 'disabled', 'hidden', 'open', 'selected'].includes(k)) {
        el[k] = v;
      } else {
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false || child === true) return;
    if (Array.isArray(child)) { child.forEach(append); return; }
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  };
  children.forEach(append);
  return el;
}

export const clear = (node) => { if (node) node.replaceChildren(); };

/** 轻量提示标：界面只放一个小 ?，说明文字放进悬停/键盘聚焦时显示的浮层，不省略也不抢主视觉。 */
export function infoTip(text, extraClass = '') {
  const t = String(text || '');
  // 只使用 CSS 自定义浮层；不要再设置原生 title，否则悬停时会同时出现两套提示。
  return h('span', {
    class: `info-tip${extraClass ? ' ' + extraClass : ''}`, tabindex: '0', role: 'note',
    'aria-label': t, dataset: { tip: t },
  });
}

export function setTip(el, text) {
  if (!el) return;
  const t = String(text || '');
  el.dataset.tip = t;
  el.setAttribute('aria-label', t);
  el.removeAttribute('title');
}
