export function parseGenInfo(text) {
  let content = String(text || '').trim();
  if (content.length >= 2) {
    const paired = (content[0] === '"' && content.at(-1) === '"')
      || (content[0] === '“' && content.at(-1) === '”');
    if (paired) content = content.slice(1, -1);
  }
  content = content.replace(/\\n/g, '\n');
  let positive = content;
  let negative = '';
  let parameters = '';
  const stepsAt = content.lastIndexOf('\nSteps:');
  if (stepsAt >= 0) {
    parameters = content.slice(stepsAt + 1).trim();
    content = content.slice(0, stepsAt).trim();
  } else {
    const stepsLine = content.match(/^Steps:.*$/m);
    if (stepsLine) {
      parameters = stepsLine[0].trim();
      content = content.replace(stepsLine[0], '').trim();
    }
  }
  const negativeAt = content.indexOf('Negative prompt:');
  if (negativeAt >= 0) {
    positive = content.slice(0, negativeAt).trim();
    negative = content.slice(negativeAt + 'Negative prompt:'.length).trim();
  } else {
    positive = content;
  }
  return {
    positive: positive.replace(/\n+/g, ' ').trim() || '（无正向提示词）',
    negative: negative || '（无负向提示词）',
    parameters: parameters || '（无参数信息）',
  };
}

export function parseParameterPairs(text) {
  return String(text || '').split(',').map((part) => part.trim()).filter(Boolean).map((part) => {
    const separator = part.indexOf(':');
    return separator > 0
      ? [part.slice(0, separator).trim(), part.slice(separator + 1).trim()]
      : [part, ''];
  });
}

// 从提示词里的 <lora:名称:权重> 提取该图片实际使用的 LoRA 列表。
// 叠加使用多个 LoRA 属于这张图片的组合关系，只在图片详情里说明，不参与 LoRA 库建卡。
export function parseLoraCombos(text) {
  const list = [];
  const re = /<lora:([^:>]+)(?::([\d.]+))?>/gi;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    let name = (match[1] || '').replace(/\\/g, '/').split('/').pop() || '';
    name = name.replace(/\.(safetensors|ckpt|pt|bin)$/i, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    const weight = match[2] || '';
    list.push(weight ? `${name}（权重 ${weight}）` : name);
  }
  if (!list.length) return '';
  return (list.length > 1 ? `叠加使用 ${list.length} 个：` : '') + list.join(' + ');
}
