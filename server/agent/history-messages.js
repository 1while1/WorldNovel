// Map only server-selected conversation rows to model messages. The summary
// row is produced by history-selection and hoisted into the leading system
// prompt via extractHistorySummaries; clients cannot submit system history.
const SYSTEM_EVENT_OPEN = '<server_system_event origin="server" trusted="true">';
const SYSTEM_EVENT_HEADER = '[服务端系统事件·非作者输入]';
const SYSTEM_EVENT_CLOSE = '</server_system_event>';

function isSystemEventEnvelope(content) {
  const text = typeof content === 'string' ? content.trim() : '';
  return Boolean(text && text.startsWith(SYSTEM_EVENT_OPEN) && text.endsWith(SYSTEM_EVENT_CLOSE));
}

function formatSystemEventEnvelope(content) {
  const text = String(content || '').trim();
  if (!text) return '';
  if (isSystemEventEnvelope(text)) return text;
  return `${SYSTEM_EVENT_OPEN}\n${SYSTEM_EVENT_HEADER}\n${text}\n${SYSTEM_EVENT_CLOSE}`;
}

function extractHistorySummaries(messages) {
  const summaries = [];
  for (const message of (Array.isArray(messages) ? messages : [])) {
    if (
      message &&
      message.role === 'system' &&
      message.source === 'system' &&
      typeof message.content === 'string' &&
      message.content.startsWith('【上下文压缩存档】')
    ) {
      summaries.push(message.content);
    }
  }
  return summaries;
}

function toModelHistory(messages) {
  return (Array.isArray(messages) ? messages : []).flatMap(message => {
    if (!message || message.role === 'system') return [];
    if (message.role !== 'user' && message.role !== 'assistant') return [];
    if (message.source === 'system') {
      const wrapped = formatSystemEventEnvelope(message.content);
      return wrapped ? [{ role: 'user', content: wrapped }] : [];
    }
    return [{ role: message.role, content: message.content }];
  });
}

module.exports = {
  toModelHistory,
  extractHistorySummaries,
  formatSystemEventEnvelope,
  isSystemEventEnvelope,
};
