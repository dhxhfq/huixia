import { h, clear, infoTip } from './dom.js';
import { showToast } from './view.js';

/** 自定义内容弹层（用于设置页、快捷键说明等），复用应用内弹层样式与遮罩。tipText：标题旁的 ? 提示标内容。 */
export function openCustomModal(title, buildBody, closeLabel = '关闭', wide = false, tipText = '') {
  const modal = document.getElementById('shortcutsModal');
  modal?.querySelector('.modal-box')?.classList.toggle('wide-modal', Boolean(wide));
  const titleEl = modal?.querySelector('h3');
  const bodyEl = document.getElementById('shortcutsBody');
  const closeBtn = document.getElementById('shortcutsCloseBtn');
  if (!modal || !bodyEl || !closeBtn) return;
  titleEl.textContent = title;
  if (tipText) titleEl.appendChild(infoTip(tipText));
  clear(bodyEl);
  buildBody(bodyEl);
  modal.hidden = false;
  closeBtn.onclick = () => { modal.hidden = true; };
}

let activeClose = null;

export function closeFormModal(result = null) {
  const modal = document.getElementById('formModal');
  if (modal) modal.hidden = true;
  if (activeClose) { const fn = activeClose; activeClose = null; fn(result); }
}

/**
 * 通用应用内表单弹层（不使用 window.prompt，避免被 WebView2/预览策略拦截）。
 * fields: [{ name, label, type: 'text'|'textarea'|'number'|'select', value, options: [{value,label}], placeholder, rows }]
 * 返回 Promise<values | null>；空字符串字段也会返回。opts.validate(values) 返回错误字符串则阻止关闭并提示。
 */
export function showFormModal({ title, fields = [], okLabel = '保存', extraNote = '', tip = '', validate = null }) {
  const modal = document.getElementById('formModal');
  const titleEl = document.getElementById('formModalTitle');
  const bodyEl = document.getElementById('formModalBody');
  const okBtn = document.getElementById('formModalOk');
  const cancelBtn = document.getElementById('formModalCancel');
  if (!modal || !bodyEl) return Promise.resolve(null);

  if (activeClose) closeFormModal(null);
  clear(bodyEl);
  titleEl.textContent = title || '编辑';
  if (tip) titleEl.appendChild(infoTip(tip));
  okBtn.textContent = okLabel || '保存';
  if (extraNote) bodyEl.appendChild(h('p', { class: 'modal-note', text: extraNote }));

  const inputs = {};
  for (const f of fields) {
    const wrap = h('label', { class: 'form-field' });
    wrap.appendChild(h('span', { class: 'form-label', text: f.label || f.name }));
    let input;
    if (f.type === 'textarea') {
      input = h('textarea', { rows: f.rows || 3, placeholder: f.placeholder || '', value: f.value ?? '' });
    } else if (f.type === 'select') {
      input = h('select', null, (f.options || []).map((o) => {
        const opt = typeof o === 'string' ? { value: o, label: o } : o;
        return h('option', { value: opt.value, text: opt.label, selected: String(opt.value) === String(f.value ?? '') });
      }));
      if (f.value !== undefined) input.value = String(f.value);
    } else {
      input = h('input', { type: f.type || 'text', value: f.value ?? '', placeholder: f.placeholder || '' });
    }
    if (f.help) wrap.appendChild(h('small', { class: 'form-help', text: f.help }));
    wrap.appendChild(input);
    bodyEl.appendChild(wrap);
    inputs[f.name] = input;
  }

  modal.hidden = false;
  const firstInput = Object.values(inputs)[0];
  if (firstInput) setTimeout(() => firstInput.focus(), 30);

  return new Promise((resolve) => {
    activeClose = resolve;
    const onOk = () => {
      const values = {};
      for (const [k, el] of Object.entries(inputs)) values[k] = el.value;
      if (validate) {
        const err = validate(values);
        if (err) { showToast(err); return; }
      }
      modal.removeEventListener('keydown', onKey);
      closeFormModal(values);
    };
    const onCancel = () => { modal.removeEventListener('keydown', onKey); closeFormModal(null); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
    };
    okBtn.onclick = onOk;
    cancelBtn.onclick = onCancel;
    modal.onclick = (e) => { if (e.target === modal) onCancel(); };
    modal.addEventListener('keydown', onKey);
  });
}
