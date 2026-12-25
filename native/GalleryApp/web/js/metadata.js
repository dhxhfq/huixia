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
