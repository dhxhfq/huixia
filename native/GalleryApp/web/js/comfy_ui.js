import { getComfyStatus, saveComfySettings, prepareComfy, submitComfyQueue, getComfyJobs, exportWorkflowJson } from './api.js';
import { h, clear } from './dom.js';
import { askConfirm, showToast } from './view.js';
import { openCustomModal } from './modal.js';
import { copyText } from './lightbox.js';
import { uiHooks } from './state.js';

export function initComfyUiModule() {
  uiHooks.openComfyDialog = (payload) => void openComfyDialog(payload || {});
}

function field(label, input, extra) {
  return h('div', { class: 'form-field', style: 'margin:0;' },
    h('span', { class: 'form-label', text: label }), input, extra || null);
}

function textInput(value, type = 'text') {
  return h('input', { class: 'comfy-input', type, value: value ?? '' });
}

export async function mountComfySettings(container) {
  if (!container) return;
  clear(container);
  container.appendChild(h('h4', { text: 'ComfyUI 出图服务', style: 'margin:16px 0 8px;' }));
  const input = h('input', { class: 'comfy-input', type: 'text', placeholder: 'http://127.0.0.1:8188' });
  const statusBox = h('div', { class: 'modal-note', style: 'margin:6px 0;', text: '正在检测连接…' });
  try {
    const st = await getComfyStatus();
    input.value = st.origin || 'http://127.0.0.1:8188';
    statusBox.textContent = st.online
      ? `当前已连接：ComfyUI v${st.version}（队列运行 ${st.queue_running} / 等待 ${st.queue_pending}）`
      : `当前连接失败：${st.error}`;
  } catch (e) { statusBox.textContent = '状态读取失败：' + e.message; }

  const btn = h('button', {
    class: 'button button-primary', text: '保存并测试连接',
    on: {
      click: async () => {
        statusBox.textContent = '正在测试连接…';
        try {
          const st = await saveComfySettings(input.value.trim());
          statusBox.textContent = st.online
            ? `连接成功：ComfyUI v${st.version}，队列运行 ${st.queue_running} / 等待 ${st.queue_pending}。已保存地址 ${st.origin}`
            : `地址已保存，但连接失败：${st.error}（请确认 ComfyUI 已启动）`;
        } catch (e) { statusBox.textContent = '保存失败：' + e.message; }
      },
    },
  });
  container.appendChild(h('p', { class: 'modal-note', text: '仅配置相册访问哪个 ComfyUI 地址，不会修改 ComfyUI 的模型路径配置文件，也不会重启 ComfyUI。' }));
  container.appendChild(h('div', { style: 'display:flex;gap:8px;align-items:center;' }, input, btn));
  container.appendChild(statusBox);
}

export async function openComfyDialog(payload) {
  const sourceArgs = payload.recipe ? { recipe_id: payload.recipe.id } : { path: payload.path || '' };
  if (!payload.recipe && !payload.path) { showToast('未指定图片来源或配方'); return; }
  const baseTitle = payload.recipe ? payload.recipe.title : (payload.path || '').split('\\').pop();

  let graphJson = '';
  let preflightOk = false;
  let jobTimer = null;

  openCustomModal(`ComfyUI 预检出图 — ${baseTitle}`, (box) => {
    const statusBar = h('div', { class: 'module-card-meta', text: '正在检测 ComfyUI 连接状态…' });
    const preflightBox = h('div', { class: 'asset-inspector', style: 'padding:10px;margin:10px 0;' },
      h('div', { class: 'inspector-label', text: '预检状态：正在预检…' }));

    const fPositive = h('textarea', { class: 'comfy-input', rows: 4 });
    const fNegative = h('textarea', { class: 'comfy-input', rows: 3 });
    const fSteps = textInput('', 'number');
    const fCfg = textInput('', 'number'); fCfg.step = '0.1';
    const fSeed = textInput('', 'number'); fSeed.step = '1';
    const fRandom = h('input', { type: 'checkbox' });
    const fSampler = textInput('');
    const fScheduler = textInput('');
    const fWidth = textInput('', 'number');
    const fHeight = textInput('', 'number');
    const fDenoise = textInput('', 'number'); fDenoise.step = '0.05';
    const fModel = textInput('');

    const loraListBox = h('div', { style: 'margin:6px 0;' });
    let loraInputs = [];
    function renderLoras(loras) {
      clear(loraListBox);
      loraInputs = [];
      if (!loras || !loras.length) { loraListBox.appendChild(h('span', { class: 'module-card-meta', text: '该工作流未使用 LoRA 节点' })); return; }
      loraListBox.appendChild(h('div', { class: 'inspector-label', text: 'LoRA 权重栈（可改权重数值，不会自动更换文件）' }));
      for (const l of loras) {
        const wi = textInput(l.weight, 'number'); wi.step = '0.05'; wi.style.maxWidth = '90px';
        loraInputs.push({ name: l.name, input: wi });
        loraListBox.appendChild(h('div', { style: 'display:flex;gap:8px;align-items:center;margin:4px 0;font-size:13px;' },
          h('span', { style: 'flex:1;word-break:break-all;', text: l.name }), h('span', { text: '权重' }), wi));
      }
    }

    const collectOverrides = () => ({
      positive: fPositive.value, negative: fNegative.value,
      steps: Number(fSteps.value) || 0, cfg: Number(fCfg.value),
      sampler_name: fSampler.value.trim(), scheduler: fScheduler.value.trim(),
      seed: Number(fSeed.value) || 0, random_seed: fRandom.checked,
      denoise: Number(fDenoise.value), width: Number(fWidth.value) || 0, height: Number(fHeight.value) || 0,
      model_name: fModel.value.trim(),
      loras: loraInputs.map((x) => ({ name: x.name, weight: Number(x.input.value) || 0 })),
    });

    function fillForm(init) {
      fPositive.value = init.positive || '';
      fNegative.value = init.negative || '';
      fSteps.value = init.steps ?? 20;
      fCfg.value = init.cfg ?? 7;
      fSeed.value = init.seed ?? 0;
      fSampler.value = init.sampler_name || '';
      fScheduler.value = init.scheduler || '';
      fWidth.value = init.width || '';
      fHeight.value = init.height || '';
      fDenoise.value = init.denoise ?? 1;
      fModel.value = init.model_name || '';
      renderLoras(init.loras || []);
    }

    function renderPreflight(pf) {
      preflightOk = Boolean(pf && pf.ok);
      clear(preflightBox);
      preflightBox.appendChild(h('div', { style: 'font-weight:600;margin-bottom:6px;' },
        h('span', { class: `badge ${preflightOk ? 'ok' : 'warn'}`, text: preflightOk ? '预检通过' : '预检未通过（已禁止直接发送）' }),
        h('span', { class: 'module-card-meta', text: `　已核对 ${pf?.checked_nodes?.length || 0} 个节点` })));
      if (pf?.issues?.length) {
        const ul = h('ul', { style: 'margin:6px 0;padding-left:20px;color:var(--danger,#c0392b);font-size:13px;' },
          pf.issues.map((s) => h('li', { text: s })));
        preflightBox.appendChild(ul);
      }
      if (pf?.warnings?.length) {
        preflightBox.appendChild(h('ul', { style: 'margin:6px 0;padding-left:20px;color:#b9770e;font-size:13px;' },
          pf.warnings.map((s) => h('li', { text: s }))));
      }
      if (!preflightOk) {
        preflightBox.appendChild(h('div', { class: 'module-card-meta', text: '可先点下方「复制工作流 JSON」粘贴到 ComfyUI 手动处理，或修正上方参数后点「重新预检参数」。' }));
      }
      submitBtn.disabled = !preflightOk;
      submitBtn.textContent = preflightOk ? '确认发送到 ComfyUI 出图' : '预检未通过，不可发送';
    }

    const rePreflightBtn = h('button', {
      class: 'button', text: '重新预检参数',
      on: {
        click: async () => {
          rePreflightBtn.disabled = true;
          try {
            const res = await prepareComfy({ ...sourceArgs, overrides: collectOverrides() });
            graphJson = res.graph_json || '';
            renderPreflight(res.preflight);
            showToast(res.preflight?.ok ? '预检通过，可发送出图' : '预检仍未通过，请查看原因');
          } catch (e) { showToast('预检请求失败：' + e.message); }
          finally { rePreflightBtn.disabled = false; }
        },
      },
    });

    const submitBtn = h('button', {
      class: 'button button-primary', text: '预检中…', disabled: true,
      on: {
        click: async () => {
          if (!preflightOk || !graphJson) { showToast('预检未通过，不能发送'); return; }
          const ok = await askConfirm(
            `即将向 ComfyUI 提交 1 个真实 GPU 出图任务。\n\n来源：${baseTitle}\n提交前请确认参数与提示词无误。是否确认发送？`,
            '确认发送出图任务', '确认发送');
          if (!ok) return;
          try {
            submitBtn.disabled = true;
            const res = await submitComfyQueue({ graph_json: graphJson, title: baseTitle });
            showToast(`已提交 ComfyUI 出图任务（prompt_id: ${(res.prompt_id || '').slice(0, 8)}…）`);
            void refreshJobs();
          } catch (e) {
            showToast('提交被拒绝或失败：' + e.message);
          } finally {
            submitBtn.disabled = !preflightOk;
          }
        },
      },
    });

    const jobsBox = h('div', { class: 'comfy-jobs' });
    const jobsWrap = h('div', { style: 'margin-top:12px;' },
      h('div', { style: 'display:flex;justify-content:space-between;align-items:center;' },
        h('strong', { style: 'font-size:14px;', text: '最近出图任务与队列状态' }),
        h('button', { class: 'button', style: 'font-size:12px;padding:3px 10px;', text: '刷新任务状态', on: { click: () => void refreshJobs() } })),
      jobsBox);

    async function refreshJobs() {
      if (!jobsBox.isConnected) { if (jobTimer) clearInterval(jobTimer); return; }
      try {
        const data = await getComfyJobs();
        const jobs = data.jobs || [];
        clear(jobsBox);
        if (!jobs.length) { jobsBox.appendChild(h('div', { class: 'module-card-meta', text: '暂无本软件提交的出图任务记录' })); return; }
        const labelMap = { running: '生成中', queued: '排队中', success: '已完成', error: '出错', unknown: '状态未知' };
        for (const j of jobs) {
          const card = h('div', { class: 'comfy-job-card' },
            h('div', { text: `${labelMap[j.status] || j.status} · ${j.title}`.slice(0, 60) }));
          for (const im of (j.images || []).slice(0, 4)) {
            const src = im.local_path ? `/infinite_image_browsing/image-thumbnail?path=${encodeURIComponent(im.local_path)}&size=240x240` : im.preview_url;
            card.appendChild(h('img', { src, alt: im.filename, loading: 'lazy', title: im.local_path || im.preview_url }));
          }
          if (!j.images?.length) card.appendChild(h('div', { class: 'module-card-meta', text: `任务号 ${j.prompt_id.slice(0, 8)}…` }));
          jobsBox.appendChild(card);
        }
      } catch { /* 网络抖动忽略本轮 */ }
    }

    box.appendChild(statusBar);
    box.appendChild(h('div', { class: 'form-field' }, h('span', { class: 'form-label', text: '正向提示词' }), fPositive));
    box.appendChild(h('div', { class: 'form-field' }, h('span', { class: 'form-label', text: '负向提示词' }), fNegative));
    box.appendChild(h('div', { class: 'comfy-form-grid' },
      field('采样步数 Steps', fSteps), field('CFG', fCfg),
      field('随机种子 Seed', fSeed, h('label', { style: 'font-size:12px;display:flex;flex-direction:row;align-items:center;gap:5px;margin-top:4px;white-space:nowrap;cursor:pointer;' }, fRandom, '每次随机种子')),
      field('采样器 sampler_name', fSampler), field('调度器 scheduler', fScheduler),
      field('宽度 width', fWidth), field('高度 height', fHeight), field('重绘幅度 denoise', fDenoise),
      field('主模型文件名（可选改）', fModel)));
    box.appendChild(loraListBox);
    box.appendChild(h('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;margin:10px 0;' },
      rePreflightBtn,
      h('button', {
        class: 'button', text: '复制工作流 JSON（保底）',
        on: { click: () => { if (graphJson) void copyText(graphJson, '预检后工作流 JSON'); else showToast('工作流尚未生成'); } },
      }),
      h('button', {
        class: 'button', text: '存为工作流 .json',
        on: {
          click: async () => {
            if (!graphJson) { showToast('工作流尚未生成'); return; }
            try {
              const r = await exportWorkflowJson({ json: graphJson, filename: 'preflight_workflow' });
              showToast('已导出工作流到 ' + r.file_path);
            } catch (e) { showToast('导出失败：' + e.message); }
          },
        },
      }),
      submitBtn));
    box.appendChild(preflightBox);
    box.appendChild(jobsWrap);

    // 初始加载：拉 ComfyUI 状态 + 原始工作流预检
    (async () => {
      try {
        const st = await getComfyStatus();
        statusBar.textContent = st.online
          ? `ComfyUI 在线（v${st.version} · 地址 ${st.origin} · 队列运行 ${st.queue_running} / 等待 ${st.queue_pending}）`
          : `ComfyUI 离线：${st.error}`;
      } catch (e) { statusBar.textContent = '连接状态检测失败：' + e.message; }

      try {
        const res = await prepareComfy(sourceArgs);
        graphJson = res.graph_json || '';
        fillForm(res.initial || {});
        renderPreflight(res.preflight);
        void refreshJobs();
        jobTimer = setInterval(() => {
          const modal = document.getElementById('shortcutsModal');
          if (!jobsBox.isConnected || (modal && modal.hidden)) { clearInterval(jobTimer); return; }
          void refreshJobs();
        }, 5000);
      } catch (e) {
        clear(preflightBox);
        preflightBox.appendChild(h('div', { class: 'badge warn', text: '无法构建出图工作流' }));
        preflightBox.appendChild(h('p', { class: 'module-card-meta', text: e.message }));
        submitBtn.disabled = true;
        submitBtn.textContent = '不可发送';
      }
    })();
  }, '关闭', true);
}
