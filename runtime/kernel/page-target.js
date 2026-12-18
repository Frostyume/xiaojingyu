export const arxivNumber = /^\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}$/;
const reserved = new Set(('about account accounts admin api apps auth billing business codespaces collections contact ' +
  'customer-stories dashboard discussions download downloads education enterprise enterprises events explore features ' +
  'gist help home inbox integrations issues join login logout marketplace mobile new notifications oauth organizations ' +
  'orgs password password-reset password_reset pricing pulls readme repositories search security sessions settings ' +
  'signup site sponsors stars support team topics trending users watch').split(' '));

// Check the raw ASCII spelling before case folding. Browser URL parsing
// would silently strip controls, collapse dot segments or drop default ports.
export function bookmarkTarget(raw) {
  if (typeof raw !== 'string' || !/^[!-~]+$/.test(raw)) return null;
  const preprint = /^https:\/\/arxiv\.org\/abs\/(\d{4}\.\d{4,5})(?:v[1-9]\d*)?$/.exec(raw);
  if (preprint && arxivNumber.test(preprint[1])) {
    return { title: 'arXiv ' + preprint[1], link: 'https://arxiv.org/abs/' + preprint[1] };
  }
  const repo = /^https:\/\/github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9][a-zA-Z0-9_.-]{0,99})$/.exec(raw);
  if (!repo) return null;
  const account = repo[1].toLowerCase(), name = repo[2].toLowerCase();
  if (reserved.has(account) || account.endsWith('-') || account.includes('--') ||
      name.includes('..') || name.endsWith('.') || name.endsWith('.git')) return null;
  return { title: 'GitHub ' + account + '/' + name, link: raw.toLowerCase() };
}

// A bookmark merges preprint versions. An outbound read must preserve the
// exact revision the owner chose. No origin, path or query is inferred.
export function canonicalPageUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 180) return null;
  const target = bookmarkTarget(raw);
  if (!target) return null;
  if (target.link.startsWith('https://github.com/')) return target.link;
  const version = raw.slice(target.link.length);
  return version === '' || /^v[1-9]\d{0,5}$/.test(version) ? raw : null;
}
