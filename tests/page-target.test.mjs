import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalPageUrl, bookmarkTarget } from '../runtime/kernel/page-target.js';

test('page target: one link parser, revision-specific reads and stable bookmarks', () => {
  const link = 'https://arxiv.org/abs/2610.11113';
  const repo = 'https://github.com/Example/Field-Notes';
  for (const value of [link, link + 'v2', link + 'v123456', 'https://arxiv.org/abs/0704.0001']) {
    assert.equal(canonicalPageUrl(value), value);
  }
  assert.equal(bookmarkTarget(link + 'v2').link, link);
  assert.equal(bookmarkTarget(repo).link, repo.toLowerCase());
  assert.equal(canonicalPageUrl(repo), repo.toLowerCase());
  assert.equal(canonicalPageUrl(link + 'v1234567'), null);
  assert.equal(bookmarkTarget(link + 'v1234567').link, link);
});

test('page target: reject ambiguous origins, web routes and identifiers without parsing or fetching', () => {
  const raw = 'https://github.com/Example/Notes';
  for (const value of [
    {}, null, 2, true, [raw], new URL(raw), '', ' ' + raw, raw + '\n', raw + '\x00', raw + '?q',
    raw + '#fragment', raw + '/issues', raw + '.git', raw + '/', raw + '.', raw + '/..',
    raw.replace('Example', 'Login'), raw.replace('Example', 'ex--ample'), raw.replace('Notes', 'No%74es'),
    raw.replace('Example', '例子'), raw.replace('.com/', '.com:443/'), raw.replace('.com/', '.com./'),
    raw.replace('.com/', '.com@other.example/'), raw.replace('https:', 'http:'),
    'https://arxiv.org/abs/2613.11113', 'https://arxiv.org/abs/2610.11113v0',
    'https://arxiv.org/pdf/2610.11113', 'https://doi.org/10.1000/example',
  ]) assert.equal(canonicalPageUrl(value), null);
});
