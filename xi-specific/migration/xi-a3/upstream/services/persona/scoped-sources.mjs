const sessionPattern = /^(group|private):[1-9]\d*$/;
const week = 7 * 24 * 3600_000;

function rows(state) {
  return [...(state?.recentMessages || []), ...(state?.unread || [])];
}

function identity(message) {
  const id = message?.messageId;
  const at = Number(message?.time);
  if (message?.isSelf || id == null || !String(id).trim() || !Number.isSafeInteger(at) || at <= 0) return null;
  return {id: String(id), at};
}

export function addReflectionSources(batch, key, state, limit) {
  if (!sessionPattern.test(key)) return [];
  const lines = [];
  for (const message of rows(state).slice(-limit)) {
    const source = identity(message);
    const text = String(message?.text || message?.plain || '').replace(/\s+/g, ' ').trim().slice(0,120);
    if (!source || !text || batch.some(item => item.key === key && item.id === source.id && item.at === source.at)) continue;
    const ref = 'R' + (batch.length + 1);
    batch.push({key, ...source, ref});
    lines.push('[' + ref + '] ' + JSON.stringify(text));
  }
  return lines;
}

// Resolve model-selected references only against the host's own snapshot.
export function selectedSources(batch, refs, previous, now) {
  const result = (Array.isArray(previous) ? previous : []).filter(item =>
    item && sessionPattern.test(item.key) && Number.isSafeInteger(item.at) && now-item.at <= week && item.at <= now);
  for (const ref of (Array.isArray(refs) ? refs : []).slice(0,3)) {
    const source = batch.find(item => item.ref === ref);
    if (!source || now-source.at > week || source.at > now ||
        result.some(item => item.key === source.key && item.id === source.id && item.at === source.at)) continue;
    result.push({key:source.key,id:source.id,at:source.at});
  }
  return result.slice(-64);
}

export function renderReflectionSources(key, state, selected, now) {
  if (!sessionPattern.test(key)) return '';
  const messages = rows(state);
  const lines = [];
  for (const source of selectedSources([], [], selected, now).filter(item => item.key === key).slice(-3)) {
    const message = messages.find(item => {
      const current = identity(item);
      return current && current.id === source.id && current.at === source.at;
    });
    const text = String(message?.text || message?.plain || '').replace(/\s+/g,' ').trim().slice(0,120);
    if (text) lines.push(JSON.stringify(text));
  }
  return lines.length ? '【本会话反思时留意过的原话】\n' + lines.join('\n') : '';
}
