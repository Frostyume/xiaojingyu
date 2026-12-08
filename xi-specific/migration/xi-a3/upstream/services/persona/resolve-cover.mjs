// Resolve against the exact shortlist supplied to the writer, after its final edit.
export function classifyCoverSource(text, candidates, { extractUrls, candidateUrlKey }) {
  const compact = value => String(value ?? '').normalize('NFKC')
    .toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const urls = extractUrls(text);
  const body = compact(urls.reduce((result, url) => result.replaceAll(url, ''), text));
  const matches = new Set();
  for (const url of urls) {
    const key = candidateUrlKey({ url });
    if (!key || !candidates.some(item => candidateUrlKey(item) === key)) return { mentioned: true };
    matches.add(key);
  }
  for (const item of candidates) {
    const title = compact(item.title);
    if (title.length < 4 || !body.includes(title)) continue;
    const key = candidateUrlKey(item);
    if (!key) return { mentioned: true };
    matches.add(key);
  }
  if (matches.size !== 1) return { mentioned: matches.size > 0 };
  const [key] = matches;
  const records = candidates.filter(item => candidateUrlKey(item) === key);
  if (new Set(records.map(item => item.image || '')).size > 1) return { mentioned: true };
  return { mentioned: true, item: records[0] };
}
