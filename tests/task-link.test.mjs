import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { smallFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';

function pair(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-smallfile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const name = 'reply.json', other = 'other.json';
  fs.writeFileSync(path.join(dir, name), '  {"ok":true}  ');
  fs.writeFileSync(path.join(dir, other), '  {"ok":true}  ');
  return { dir, name, other: path.join(dir, other) };
}

test('smallFile retries once when the file is swapped between lstat and open', t => {
  const { dir, name, other } = pair(t);
  const realOpen = fs.openSync.bind(fs);
  let opens = 0;
  t.mock.method(fs, 'openSync', (target, flags, mode) => {
    opens += 1;
    return opens === 1 ? realOpen(other, flags, mode) : realOpen(target, flags, mode);
  });
  assert.equal(smallFile(dir, name, 1024), '{"ok":true}');
  assert.equal(opens, 2);
});

test('smallFile stops after a single retry when both reads observe changed', t => {
  const { dir, name, other } = pair(t);
  const realOpen = fs.openSync.bind(fs);
  let opens = 0;
  t.mock.method(fs, 'openSync', (target, flags, mode) => {
    opens += 1;
    return realOpen(other, flags, mode);
  });
  assert.throws(() => smallFile(dir, name, 1024), { message: 'changed' });
  assert.equal(opens, 2);
});
