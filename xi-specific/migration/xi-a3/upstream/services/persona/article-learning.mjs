// Only the public-article reader calls this with its host-verified quotation.
// The model may select words; it cannot supply replacement source text.
export function articleLearning(selection, article, sensitive) {
  if (!selection || !article || typeof article.quote !== 'string' || sensitive.test(article.quote)) return null;
  const picked = {};
  for (const [name, max] of [['topic',24],['learning',40],['quirk',12]]) {
    const text = selection[name];
    if (typeof text !== 'string' || text.length < 2 || text.length > max ||
        text !== text.trim() || /[\r\n\u0000-\u001f]/u.test(text) || !article.quote.includes(text)) continue;
    picked[name] = text;
  }
  return Object.keys(picked).length ? picked : null;
}

// Merge verified selections once. The ledger and the persona live in one JSON write.
export function applyArticleSelections(input, notes, previous, sensitive) {
  const seen = new Set(Array.isArray(previous) ? previous : []);
  const additions = [];
  for (const note of [...notes].reverse()) {
    const a = note?.article;
    if (note?.coverage !== 'public-article-passage' || !a || !/^[0-9a-f]{64}$/.test(a.revision) ||
        !Number.isSafeInteger(a.quoteStart) || a.quoteStart < 0 || typeof note.url !== 'string') continue;
    const id=JSON.stringify([note.url,a.revision,a.quoteStart]);
    if (seen.has(id)) continue;
    const picked=articleLearning(note.publicLearning,a,sensitive);
    if (!picked) continue;
    if (picked.topic) (input.interests ??= []).push({topic:picked.topic,delta:0.1});
    if (picked.learning) (input.learnings ??= []).push(picked.learning);
    if (picked.quirk) (input.quirks ??= []).push(picked.quirk);
    seen.add(id);
    additions.push(id);
    if (additions.length===1) break;
  }
  return [...seen].slice(-128);
}
