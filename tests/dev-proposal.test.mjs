import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validProposalId,
  safeRelTarget,
  createProposal,
  listProposals,
  proposalSummary,
  readResult,
  writeResult,
  normalizeProposalResult,
  mergeProposal, proposalMergeRevision,
  rejectProposal,
  notificationFor,
  buildQoderTaskPrompt
} from '../runtime/orchestration/dev-proposals.js';

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-proposal-test-'));
  const dir = path.join(base, 'state', 'dev-proposals');
  const repo = path.join(base, 'repo');
  const worktreeRoot = path.join(base, 'worktrees');
  const worktree = path.join(worktreeRoot, 'daily_ping');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  return { base, dir, repo, worktreeRoot, worktree };
}

const feature = {
  id: 'daily_ping',
  label: '每日播报',
  action: { type: 'send_text', text: '每天播一条天气' },
  targets: ['group:1']
};

test('提案 id 与路径安全', () => {
  assert.equal(validProposalId('daily_ping'), true);
  assert.equal(validProposalId('../evil'), false);
  assert.equal(validProposalId('Bad-Id'), false);
  assert.equal(safeRelTarget('src/a.js'), 'src/a.js');
  assert.equal(safeRelTarget('src\\a.js'), 'src/a.js');
  assert.equal(safeRelTarget('../a.js'), '');
  assert.equal(safeRelTarget('C:/a.js'), '');
  assert.equal(safeRelTarget('/etc/passwd'), '');
  assert.equal(safeRelTarget(''), '');
});

test('提案落盘、列表与摘要', () => {
  const { dir } = sandbox();
  const created = createProposal({ dir, id: 'daily_ping', feature, now: 1000 });
  assert.equal(created.ok, true);
  assert.ok(fs.existsSync(path.join(dir, 'daily_ping.json')));
  const listed = listProposals(dir);
  assert.equal(listed.length, 1);
  const summary = proposalSummary(listed[0]);
  assert.equal(summary.id, 'daily_ping');
  assert.equal(summary.status, 'proposed');
  assert.equal(summary.label, '每日播报');
  assert.equal(createProposal({ dir, id: '../x', feature }).ok, false);
});

test('Qoder 回传结果校验：只接受 tested/failed 与安全相对路径', () => {
  const ok = normalizeProposalResult({ status: 'tested', worktree: 'D:/wt/daily_ping', changed: ['src/a.js', 'src\\b.js'] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.result.changed, ['src/a.js', 'src/b.js']);
  assert.equal(normalizeProposalResult({ status: 'done', worktree: 'x' }).ok, false);
  assert.equal(normalizeProposalResult({ status: 'tested', worktree: '' }).ok, false);
  assert.equal(normalizeProposalResult({ status: 'tested', worktree: 'x', changed: [] }).ok, false);
  assert.equal(normalizeProposalResult({ status: 'tested', worktree: 'x', changed: ['../evil.js'] }).ok, false);
  assert.equal(normalizeProposalResult({ status: 'failed', worktree: 'x', changed: [] }).ok, true);
});

test('端到端：提案 → 隔离实现回传 → 通知 → 确认合并 → verify 通过', () => {
  const { dir, repo, worktree, worktreeRoot } = sandbox();
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'old');
  fs.writeFileSync(path.join(worktree, 'src', 'a.js'), 'new');
  createProposal({ dir, id: 'daily_ping', feature });
  // Qoder 会话在隔离副本完成后回传 result.json
  writeResult(dir, 'daily_ping', {
    status: 'tested',
    worktree,
    changed: ['src/a.js'],
    diffStat: ' src/a.js | 2 +-',
    logPath: 'state/dev-proposals/daily_ping.log'
  });
  const result = readResult(dir, 'daily_ping');
  const text = notificationFor(result);
  assert.match(text, /代码提案完成/);
  assert.match(text, /合并 daily_ping/);
  // 通知一次后不再重复
  writeResult(dir, 'daily_ping', { ...result, notified: true });
  assert.equal(notificationFor(readResult(dir, 'daily_ping')), null);

  const merged = mergeProposal({
    dir,
    id: 'daily_ping',
    root: repo, worktreeDir: worktreeRoot,
    backupRoot: path.join(dir, '..', 'dev-backups'),
    verify: () => ({ ok: true, output: '44/44' })
  });
  assert.equal(merged.ok, true);
  assert.deepEqual(merged.changed, ['src/a.js']);
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'a.js'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(dir, '..', 'dev-backups', 'daily_ping', 'src', 'a.js'), 'utf8'), 'old');
  assert.equal(readResult(dir, 'daily_ping').status, 'merged');
});

test('合并门禁：未测试拒绝、verify 失败回滚、副本缺失拒绝', () => {
  const { dir, repo, worktree, worktreeRoot } = sandbox();
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'old');
  fs.writeFileSync(path.join(worktree, 'src', 'a.js'), 'new');
  fs.writeFileSync(path.join(worktree, 'src', 'b.js'), 'brand-new');
  createProposal({ dir, id: 'daily_ping', feature });
  const backupRoot = path.join(dir, '..', 'dev-backups');
  writeResult(dir, 'daily_ping', { status: 'proposed', worktree, changed: ['src/a.js'] });
  assert.equal(mergeProposal({ dir, id: 'daily_ping', root: repo, worktreeDir: worktreeRoot, backupRoot, verify: () => ({ ok: true }) }).ok, false);

  writeResult(dir, 'daily_ping', { status: 'tested', worktree, changed: ['src/a.js', 'src/b.js'] });
  const failed = mergeProposal({ dir, id: 'daily_ping', root: repo, worktreeDir: worktreeRoot, backupRoot, verify: () => ({ ok: false, output: 'boom' }) });
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'a.js'), 'utf8'), 'old');
  assert.equal(fs.existsSync(path.join(repo, 'src', 'b.js')), false);
  assert.equal(readResult(dir, 'daily_ping').status, 'tested');
  assert.match(readResult(dir, 'daily_ping').lastMergeError, /boom/);

  writeResult(dir, 'daily_ping', { status: 'tested', worktree: path.join(dir, 'missing'), changed: ['src/a.js'] });
  assert.equal(mergeProposal({ dir, id: 'daily_ping', root: repo, worktreeDir: worktreeRoot, backupRoot, verify: () => ({ ok: true }) }).ok, false);
});

test('丢弃提案：清理副本并标记 rejected', () => {
  const { dir, worktree, worktreeRoot } = sandbox();
  createProposal({ dir, id: 'daily_ping', feature });
  writeResult(dir, 'daily_ping', { status: 'tested', worktree, changed: ['src/a.js'] });
  fs.writeFileSync(path.join(dir, 'daily_ping.patch'), 'diff');
  const rejected = rejectProposal({ dir, id: 'daily_ping', worktreeDir: worktreeRoot });
  assert.equal(rejected.ok, true);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(fs.existsSync(path.join(dir, 'daily_ping.patch')), false);
  assert.equal(readResult(dir, 'daily_ping').status, 'rejected');
});

test('交给 Qoder 的任务文本包含回传路径约定与边界', () => {
  const prompt = buildQoderTaskPrompt({ id: 'daily_ping', feature, root: 'C:/repo/qq-bridge', worktreeDir: 'D:/wt' });
  assert.match(prompt, /dev-proposals[\\/]daily_ping\.result\.json/);
  assert.match(prompt, /D:[\\/]wt[\\/]daily_ping/);
  assert.match(prompt, /不要合并/);
  assert.match(prompt, /不要向 QQ/);
  assert.match(prompt, /npm run verify/);
});

function reviewedBatch(t, changed = ['src/a.js', 'src/b.js']) {
  const { base, dir, repo, worktreeRoot, worktree } = sandbox();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const backupRoot = path.join(base, 'backups'), id = 'daily_ping';
  const old = path.join(repo, 'src', 'a.js'), added = path.join(repo, 'src', 'b.js');
  fs.writeFileSync(old, 'original');
  fs.writeFileSync(path.join(worktree, 'src', 'a.js'), 'first');
  fs.writeFileSync(path.join(worktree, 'src', 'b.js'), 'second');
  createProposal({ dir, id, feature });
  writeResult(dir, id, { status: 'tested', worktree, changed });
  const merge = verify => mergeProposal({ dir, id, root: repo, worktreeDir: worktreeRoot, backupRoot, verify });
  return { dir, id, repo, old, added, backupRoot, worktree, merge };
}

test('proposal batch: missing or non-file source leaves every target unchanged, with no verifier run', t => {
  const { old, worktree, merge, dir, id } = reviewedBatch(t);
  const b = path.join(worktree, 'src', 'b.js');
  fs.unlinkSync(b);
  let calls = 0;
  const verify = () => { calls++; return { ok: true }; };
  const missing = merge(verify);
  assert.equal(missing.ok, false);
  assert.equal(fs.readFileSync(old, 'utf8'), 'original');
  fs.mkdirSync(b);
  assert.equal(merge(verify).ok, false);
  assert.equal(fs.readFileSync(old, 'utf8'), 'original');
  assert.equal(calls, 0);
  assert.equal(readResult(dir, id).status, 'tested');
});

test('proposal batch: an interrupted second replacement restores the first file and removes temporary files', t => {
  const { old, repo, merge, added } = reviewedBatch(t);
  const rename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.resolve(to) === path.resolve(added)) throw new Error('simulated interrupted copy');
    return rename(from, to);
  });
  const result = merge(() => { calls++; return { ok: true }; });
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(old, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(path.join(repo, 'src')), ['a.js']);
});

test('proposal batch: result publication failure must not leave applied files or remove the first backup', t => {
  const { old, added, dir, id, merge, backupRoot } = reviewedBatch(t);
  const rename = fs.renameSync;
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === id + '.result.json') throw new Error('cannot save result');
    return rename(from, to);
  });
  const res = merge(() => ({ ok: true }));
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(fs.readFileSync(old, 'utf8'), 'original');
  assert.equal(fs.existsSync(added), false);
  assert.equal(readResult(dir, id).status, 'tested');
  hook.mock.restore();
  fs.writeFileSync(old, 'second baseline');
  assert.equal(merge(() => ({ ok: true })).ok, true);
  assert.equal(fs.readFileSync(path.join(backupRoot, id, 'src', 'a.js'), 'utf8'), 'original');
  assert.equal(readResult(dir, id).status, 'merged');
});

test('proposal batch: concurrent target edits survive rollback and are explicitly reported', t => {
  const { old, added, merge, dir, id } = reviewedBatch(t);
  const res = merge(() => {
    fs.writeFileSync(old, 'later edit');
    return { ok: true };
  });
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, false);
  assert.match(res.rollbackErrors.join(' '), /a\.js/);
  assert.equal(fs.readFileSync(old, 'utf8'), 'later edit');
  assert.equal(fs.existsSync(added), false);
  assert.equal(readResult(dir, id).status, 'tested');
});

test('proposal batch: a superseded result cannot mark an earlier revision merged or overwrite a rejection', t => {
  const { old, added, dir, id, merge, worktree } = reviewedBatch(t);
  const res = merge(() => {
    writeResult(dir, id, { status: 'rejected', worktree, changed: [] });
    return { ok: true };
  });
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(readResult(dir, id).status, 'rejected');
  assert.equal(fs.readFileSync(old, 'utf8'), 'original');
  assert.equal(fs.existsSync(added), false);
});

test('proposal approval: a revision pins the source, existing files, proposal text and result but not notification bookkeeping', t => {
  const { old, dir, id, repo, worktree, backupRoot } = reviewedBatch(t);
  const options = { root: repo, dir, id, worktreeDir: path.dirname(worktree) };
  const expectedRevision = proposalMergeRevision(options);
  assert.match(expectedRevision, /^[a-f0-9]{64}$/);
  const reported = readResult(dir, id);
  writeResult(dir, id, { ...reported, notified: true, notifiedAt: Date.now(), notifyAttempts: 1 });
  assert.equal(proposalMergeRevision(options), expectedRevision);
  let calls = 0;
  const approve = () => mergeProposal({ ...options, backupRoot, expectedRevision, verify() { calls++; return { ok: true }; } });
  const src = path.join(worktree, 'src', 'a.js');
  fs.writeFileSync(src, 'other');
  assert.equal(approve().ok, false);
  fs.writeFileSync(src, 'first');
  fs.writeFileSync(old, 'more recent');
  assert.equal(approve().ok, false);
  assert.equal(fs.readFileSync(old, 'utf8'), 'more recent');
  fs.writeFileSync(old, 'original');
  writeResult(dir, id, { ...reported, diffStat: 'replacement' });
  assert.equal(approve().ok, false);
  writeResult(dir, id, reported);
  createProposal({ dir, id, feature: { ...feature, label: '另一项需求' } });
  assert.equal(approve().ok, false);
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(backupRoot), false);
  assert.equal(fs.readFileSync(old, 'utf8'), 'original');
  const refreshed = proposalMergeRevision(options);
  assert.notEqual(refreshed, expectedRevision);
  assert.equal(mergeProposal({ ...options, backupRoot, expectedRevision: refreshed, verify: () => ({ ok: true }) }).ok, true);
  assert.equal(readResult(dir, id).mergedFiles.length, 2);
});

test('proposal approval: unknown result locations do not change the baseline or remove non-proposal directories', t => {
  const { old, dir, id, repo, worktree, merge } = reviewedBatch(t);
  writeResult(dir, id, { status: 'tested', worktree: repo, changed: ['src/a.js'] });
  assert.equal(merge(() => ({ ok: true })).ok, false);
  const verdict = rejectProposal({ dir, id, worktree: repo, worktreeDir: path.dirname(worktree) });
  assert.equal(verdict.worktreeSkipped, true);
  assert.equal(fs.readFileSync(old, 'utf8'), 'original');
});

test('proposal notice: unconfirmed direct sends, rejected deliveries and interrupted reports never imply delivery or start another attempt', async t => {
  const { deliverProposalNotice } = await import('../runtime/orchestration/dev-proposals.js');
  for (const mode of ['false', 'throw', 'superseded', 'success']) {
    const { dir, id } = reviewedBatch(t);
    let sends = 0;
    const run = () => deliverProposalNotice({
      dir, item: listProposals(dir)[0], ownerKey: 'private:10001', textFor: () => ({ text: 'review' }),
      sendDirect: async () => {
        sends++;
        if (mode === 'throw') throw new Error('simulated failure');
        if (mode === 'superseded') writeResult(dir, id, { status: 'rejected' });
        return mode !== 'false';
      },
    });
    if (['throw','superseded'].includes(mode)) await assert.rejects(run());
    else assert.equal(await run(), mode === 'success');
    const saved = readResult(dir, id);
    assert.equal(saved.notified === true, mode === 'success');
    if (mode === 'superseded') assert.equal(saved.status, 'rejected');
    assert.equal(await run(), false);
    assert.equal(sends, 1);
  }
});
