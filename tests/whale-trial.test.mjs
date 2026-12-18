import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { createTrialOwner, trialMailHeaders } from '../tools/whale-trial-owner.mjs';
import { runTrial } from '../tools/whale-trial.mjs';

function temp(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'whale-test-owner-'));
  fs.mkdirSync(path.join(root, 'state'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('trial owner: refuses any existing data and will not overwrite a replaced lock', async t => {
  const root = temp(t), file = path.join(root, 'state', 'bridge.lock');
  fs.writeFileSync(file, 'untouched');
  assert.throws(() => createTrialOwner({ root }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'untouched');
  fs.unlinkSync(file);
  const owner = createTrialOwner({ root });
  try {
    fs.writeFileSync(file, 'replacement');
    assert.equal(await owner.restart(), false);
    assert.match(await owner.submit('我的委托'), /已结束/);
  } finally { owner.close(); }
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
});

test('trial owner: isolated in-memory state, per-command receipts, local lifetime', async t => {
  const root = temp(t);
  const owner = createTrialOwner({ root });
  try {
    const [created, list] = await Promise.all([
      owner.submit('委托 明天 10:00 整理模拟清单'), owner.submit('我的委托'),
    ]);
    assert.match(list, /整理模拟清单/);
    assert.notEqual(created, list);
    const agenda = await owner.submit('帮我看看 明天有什么安排？！');
    assert.match(agenda, /10:00–11:00、14:30–15:30/);
    assert.match(agenda, /提醒时间重叠 1 项/);
    assert.doesNotMatch(agenda, /整理模拟清单/);
    assert.doesNotMatch(await owner.submit('测试其他内容'), /整理模拟清单/);
    assert.match(await owner.submit('我的委托\n我的委托'), /单行/);
    assert.equal(fs.readdirSync(path.join(root, 'state')).some(f => /\.(sqlite|db)/u.test(f)), false);
  } finally { owner.close(); }
  assert.equal(await owner.restart(), false);
  assert.match(await owner.submit('我的委托'), /已结束/);
  assert.equal(fs.existsSync(path.join(root, 'state', 'bridge.lock')), false);
  const other = createTrialOwner({ root: temp(t) });
  try { assert.doesNotMatch(await other.submit('我的委托'), /整理模拟清单/); }
  finally { other.close(); }
});

// Exercise only the injected form with an isolated document and no browser/network.
function trialForm(submit, restart) {
  const src = fs.readFileSync(new URL('../tools/whale-trial-browser.mjs', import.meta.url), 'utf8');
  const controls = [], noop = () => {};
  let focused;
  function createElement(tag) {
    const node = { tag, value: '', setAttribute: noop, toggleAttribute: noop,
      style: { setProperty: noop }, focus() { focused = this; },
      get isConnected() { return !!this.parentNode?.isConnected; },
      append(...children) { for (const child of children) child.parentNode = this; },
      remove() { this.parentNode = null; },
      attachShadow() { return Object.assign(createElement('shadow'), { parentNode: this }); },
      addEventListener(type, handler) { this['on' + type] = handler; },
      click() { return this.onclick({ isTrusted: false }); } };
    controls.push(node);
    return node;
  }
  const workspace = { isConnected: true, getBoundingClientRect: () => ({ left: 240, top: 60 }) };
  const observer = class { observe() {} disconnect() {} };
  vm.runInNewContext(src.slice(src.indexOf('function mountTrial('), src.indexOf('export async function openTrialBrowser(')) +
    "\nmountTrial({key:'test', maxChars:480, restartKey})", {
    restartKey: restart ? 'test-restart' : null,
    window: { addEventListener: noop, __whaleTrialSubmit(key, text) { assert.equal(key, 'test'); return submit(text); },
      __whaleTrialRestart(key) { assert.equal(key, 'test-restart'); return restart(); } },
    document: { body: { isConnected: true, append(node) { node.parentNode = this; }, hasAttribute: () => false }, createElement, addEventListener: noop,
      querySelector: name => name === '.wh-workspace' ? workspace : null, querySelectorAll: () => [] },
    innerHeight: 800, ResizeObserver: observer, MutationObserver: observer,
  });
  const get = (tag, text) => controls.find(node => node.isConnected && node.tag === tag && (!text || node.textContent === text));
  get('button').onclick();
  return { form: get('form'), field: get('textarea'), example: get('button', '填入每日计划示例'),
    restart: get('button', '重启模拟桥接'), cancel: get('button', '取消'), confirm: get('button', '确认重启'),
    launch: get('button'), focused: () => focused, review: get('section'),
    result: controls.find(node => node.className === 'result'), close: get('button', '收起'),
    guide: controls.find(node => node.tag === 'p' && node.textContent.includes('每日审批')) };
}

test('trial panel: restarting is optional, requires confirmation and leaves drafts intact on cancel', async () => {
  assert.equal(trialForm(() => {}).restart, undefined);
  const clicks = [], ui = trialForm(() => clicks.push('send'), () => clicks.push('restart'));
  ui.field.value = '未发送的文字';
  ui.field.oninput();
  ui.restart.click();
  assert.equal(ui.review.hidden, true);
  ui.restart.onclick({ isTrusted: true });
  assert.equal(ui.review.hidden, false);
  assert.equal(ui.focused(), ui.cancel);
  await ui.form.onsubmit({ preventDefault() {} });
  await ui.confirm.click();
  ui.cancel.click();
  assert.equal(ui.review.hidden, true);
  assert.equal(ui.focused(), ui.restart);
  assert.equal(ui.field.value, '未发送的文字');
  await ui.confirm.onclick({ isTrusted: true });
  assert.deepEqual(clicks, []);
});

test('trial panel: restarting wipes trial codes, blocks duplicate actions and drops late results', async () => {
  let finish, restarts = 0, submissions = 0;
  const ui = trialForm(() => { submissions++; return '上次的模拟回复'; }, () => {
    restarts++;
    return new Promise(resolve => { finish = resolve; });
  });
  const press = button => button.onclick({ isTrusted: true });
  ui.field.value = '我的委托';
  await ui.form.onsubmit({ preventDefault() {} });
  assert.equal(ui.result.textContent, '上次的模拟回复');
  ui.field.value = '授权记忆 0123456789ab';
  ui.field.oninput();
  press(ui.restart);
  const first = press(ui.confirm);
  assert.equal(ui.field.value, '');
  assert.equal(ui.result.textContent, '');
  assert.equal(ui.confirm.disabled, true);
  assert.equal(ui.field.disabled, true);
  await press(ui.confirm);
  await ui.form.onsubmit({ preventDefault() {} });
  assert.equal(restarts, 1);
  assert.equal(submissions, 1);
  finish(true);
  await first;
  assert.match(ui.result.textContent, /^模拟桥接已重启。.*重新连接工作空间/);
  assert.equal(ui.field.disabled, false);
  press(ui.restart);
  const failed = press(ui.confirm);
  finish('true');
  await failed;
  assert.match(ui.result.textContent, /^未能确认重启成功。.*不会自动重试/);
  assert.equal(restarts, 2);
  press(ui.restart);
  const late = press(ui.confirm);
  ui.close.click();
  ui.launch.click();
  finish(true);
  await late;
  assert.equal(ui.result.textContent, '');
  assert.equal(ui.field.value, '');
  assert.equal(restarts, 3);
});

function trialHealth(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'state', 'runtime-health.json'), 'utf8'));
}

function trialMailbox(root, peer = createIdentity()) {
  const dir = path.join(root, 'state');
  const key = trialHealth(root).workspacePublic;
  let serial = 0;
  return async function call(op, args = {}) {
    const nonce = (++serial).toString(16).padStart(32, '0');
    const packet = peer.seal(key, { nonce, at: Date.now(), body: { op, ...args } });
    fs.writeFileSync(path.join(dir, requestFile), JSON.stringify(packet), { flag: 'wx' });
    const file = path.join(dir, answerFile);
    for (let i = 0; i < 120; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      if (!fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(raw, /整理资料|授权单次审批|确认委托|演练|@trial\.invalid|授权邮件/);
      const envelope = JSON.parse(raw);
      if (envelope.from !== key) continue;
      const response = peer.open(envelope);
      if (response.nonce === nonce) return response.reply;
    }
    assert.fail('试用邮箱未收到回执');
  };
}

test('trial owner: daily example is opt-in, acknowledged locally, handed off only with revocable approval', async t => {
  const root = temp(t);
  const owner = createTrialOwner({ root });
  try {
    const call = trialMailbox(root);
    const sent = [];
    const ui = trialForm(text => { sent.push(text); return owner.submit(text); });
    assert.match(ui.guide.textContent, /“＋”.*“每日审批”/);
    ui.field.value = '未发送的文字';
    ui.field.oninput();
    assert.equal(ui.example.disabled, true);
    ui.example.onclick();
    assert.equal(ui.field.value, '未发送的文字');
    ui.field.value = '';
    ui.field.oninput();
    ui.example.onclick();
    assert.match(ui.field.value, /^委托 每天 (09:30|15:00) 整理资料 共 3 次$/);
    assert.deepEqual(sent, []);
    assert.deepEqual(await call('proposalConnect'), { state: 'empty' });
    const draft = ui.field.value;
    await ui.form.onsubmit({ preventDefault() {} });
    assert.deepEqual(sent, [draft]);
    assert.equal(ui.field.value, '');
    assert.match(ui.result.textContent, /^每日委托待确认.*\n整理资料\n首次计划/);
    ui.close.onclick();
    assert.equal(ui.result.textContent, '');
    assert.match(await owner.submit('待确认委托'), /原申请回执已核实/);
    assert.doesNotMatch(await owner.submit('我的委托'), /c_[a-f0-9]{16}/);
    const pending = await call('proposalConnect');
    assert.equal(pending.state, 'pending');
    assert.doesNotMatch(JSON.stringify(pending), /整理资料/);
    assert.match(await owner.submit('授权单次审批 ' + pending.code), /已授权此 DSH 页面/);
    const handoff = await call('proposalRead');
    assert.equal(handoff.state, 'ready');
    assert.equal(handoff.proposal.rows.length, 1);
    const [row] = handoff.proposal.rows;
    assert.deepEqual(Object.keys(row).sort(), ['count', 'expiresAt', 'first', 'goal', 'id']);
    assert.equal(row.goal, '整理资料');
    assert.equal(row.count, 3);
    assert.equal(row.first.slice(-5), draft.split(' ')[2]);
    assert.match(await owner.submit('撤销单次审批'), /已撤销桌面单次审批/);
    assert.deepEqual(await call('proposalRead'), { state: 'denied' });
    assert.match(await owner.submit('待确认委托'), /待确认委托 · 1 项/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'state', 'runtime-health.json'), 'utf8'), /整理资料|授权单次审批|确认委托/);
  } finally { owner.close(); }
});

test('trial mail: read-only samples use the local calendar day, including at midnight', () => {
  for (const now of [
    new Date(2026, 0, 1), new Date(2028, 2, 1, 0, 0, 0, 1), new Date(2026, 2, 8, 23, 59),
    new Date(2026, 10, 1, 0, 5), new Date(2026, 10, 1, 14, 50),
  ]) {
    const items = trialMailHeaders(now.getTime());
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    assert.equal(items.length, 5);
    for (const [index, item] of items.entries()) {
      assert.ok(item.at <= now.getTime());
      assert.equal(new Date(item.at).toDateString(), (index === 4 ? yesterday : now).toDateString());
      assert.match(item.subject, /^演练 · /);
      assert.match(item.from, /^[a-z]+@trial\.invalid$/);
      assert.match(item.replyTo, /^[a-z]+@trial\.invalid$/);
      assert.deepEqual(Object.keys(item).sort(), ['at', 'from', 'replyTo', 'subject']);
    }
    assert.match(items[4].subject, /紧急/);
  }
});

test('trial mail: independent authorization, fictional headers, shared drafts, revoke and delete', async t => {
  const root = temp(t);
  const owner = createTrialOwner({ root });
  const alias = 'trial';
  const body = '演练草稿，已收到报名表。';
  let savedId;
  try {
    const call = trialMailbox(root);
    const turn = n => n.toString(16).padStart(32, '0');
    const denied = { state: 'denied' };
    assert.deepEqual(await call('mailFetch', { alias, turn: turn(1) }), denied);
    async function connect() {
      const challenge = await call('mailConnect');
      assert.equal(challenge.state, 'pending');
      assert.deepEqual(Object.keys(challenge).sort(), ['code', 'state', 'until']);
      assert.match(await owner.submit('授权邮件 ' + challenge.code), /已授权此 DSH 页面/);
      const view = await call('mailRead');
      assert.equal(view.mail.status, 'idle');
      assert.deepEqual(view.mail.accounts, [{ alias, provider: 'qq' }]);
      assert.deepEqual(view.mail.items, []);
    }
    await connect();
    assert.equal((await call('mailFetch', { alias, turn: turn(2) })).mail.status, 'loading');
    const { mail } = await call('mailRead');
    assert.equal(mail.status, 'headers');
    assert.equal(mail.items.length, 5);
    assert.doesNotMatch(JSON.stringify(mail), /grant|token|password|authorization|body|access/i);
    const [first, meeting, review, newsletter, old] = mail.items;
    assert.match(first.subject, /截止/);
    assert.equal(first.from, first.replyTo);
    assert.match(meeting.subject, /会议变更/);
    assert.notEqual(meeting.from, meeting.replyTo);
    assert.match(review.subject, /请尽快提交/);
    assert.equal(review.from, review.replyTo);
    assert.notEqual(first.from, review.from);
    assert.match(newsletter.subject, /简报/);
    assert.match(old.subject, /紧急/);
    const save = { id: first.id, body, turn: turn(3) };
    const result = await call('mailSave', save);
    assert.equal(result.mail.status, 'saved');
    const [draft] = result.mail.items;
    assert.equal(draft.body, body);
    assert.equal(draft.address, 'owner@trial.invalid');
    assert.equal(draft.replyTo, first.replyTo);
    assert.equal(draft.subject, 'Re: ' + first.subject);
    savedId = draft.id;
    assert.deepEqual((await call('mailSave', save)).mail.items, [draft]);
    const local = await owner.submit('查看草稿 ' + savedId);
    assert.match(local, /尚未发送/);
    assert.ok(local.includes(body));
    assert.match(await owner.submit('撤销邮件'), /已撤销/);
    assert.deepEqual(await call('mailDelete', { id: savedId, turn: turn(4) }), denied);
    await connect();
    assert.deepEqual((await call('mailDrafts', { alias, turn: turn(5) })).mail.items, [draft]);
    const deleted = await call('mailDelete', { id: savedId, turn: turn(6) });
    assert.equal(deleted.mail.status, 'deleted');
    assert.deepEqual(deleted.mail.items, []);
    assert.match(await owner.submit('查看草稿 ' + savedId), /已过期或不属于当前账户/);
    const dir = path.join(root, 'state');
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'runtime-health.json'), 'utf8'), /演练草稿|@trial\.invalid|报名表/);
    assert.equal(fs.readdirSync(dir).some(f => /\.(sqlite|db|key)/u.test(f)), false);
  } finally { owner.close(); }
});

test('trial restart: refresh the bridge identity and grants but retain this trial’s task and local draft', async t => {
  const root = temp(t), dir = path.join(root, 'state');
  const owner = createTrialOwner({ root }), peer = createIdentity();
  const alias = 'trial', denied = { state: 'denied' };
  const authorize = async (call, op, command) => {
    const challenge = await call(op);
    assert.equal(challenge.state, 'pending');
    assert.match(await owner.submit(command + ' ' + challenge.code), /^已授权/);
  };
  try {
    const call = trialMailbox(root, peer);
    await owner.submit('委托 明天 10:00 整理演练资料');
    await authorize(call, 'connect', '授权任务台');
    const { items: [task], total } = await call('list', { page: 0 });
    assert.equal(total, 1);
    assert.equal(task.goal, '整理演练资料');
    assert.equal(task.status, 'active');
    await authorize(call, 'mailConnect', '授权邮件');
    assert.equal((await call('mailFetch', { alias, turn: '1'.repeat(32) })).mail.status, 'loading');
    const { mail } = await call('mailRead');
    const body = '演练草稿，重启后按编号核对。';
    const result = await call('mailSave', { id: mail.items[0].id, body, turn: '2'.repeat(32) });
    assert.equal(result.mail.status, 'saved');
    const [draft] = result.mail.items;
    assert.equal(draft.body, body);
    const pending = await call('dialogConnect');
    assert.equal(pending.state, 'pending');
    const before = trialHealth(root);
    const delayed = peer.seal(before.workspacePublic, {
      nonce: 'f'.repeat(32), at: Date.now(), body: { op: 'dialogConnect' },
    });
    const [list, restarted, oldCode] = await Promise.all([
      owner.submit('我的委托'), owner.restart(), owner.submit('授权对话 ' + pending.code),
    ]);
    assert.ok(list.includes(task.id));
    assert.equal(restarted, true);
    assert.match(oldCode, /没有匹配的对话申请/);
    const after = trialHealth(root);
    assert.equal(after.pid, process.pid);
    assert.notEqual(after.instance, before.instance);
    assert.notEqual(after.workspacePublic, before.workspacePublic);
    assert.doesNotMatch(JSON.stringify(after), /演练资料|演练草稿|@trial\.invalid/);

    // A fresh, unconsumed envelope issued before restart cannot open a new request.
    const request = path.join(dir, requestFile), answer = path.join(dir, answerFile);
    const lastAnswer = () => fs.existsSync(answer) ? fs.readFileSync(answer, 'utf8') : null;
    const previous = lastAnswer();
    fs.writeFileSync(request, JSON.stringify(delayed), { flag: 'wx' });
    for (let i = 0; i < 120 && fs.existsSync(request); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(request), false);
    assert.equal(lastAnswer(), previous);

    // Same page, new bridge key. Each access must be explicitly reauthorized.
    const again = trialMailbox(root, peer), locate = { id: task.id };
    assert.deepEqual(await again('dialogRead'), denied);
    assert.deepEqual(await again('locate', locate), denied);
    assert.deepEqual(await again('mailRead'), denied);
    await authorize(again, 'connect', '授权任务台');
    const page = await again('locate', locate);
    assert.equal(page.total, 1);
    const [restored] = page.items;
    assert.equal(restored.id, task.id);
    assert.equal(restored.goal, task.goal);
    assert.equal(restored.status, task.status);
    assert.notEqual(restored.revision, task.revision);
    assert.deepEqual(await again('mailRead'), denied);
    await authorize(again, 'mailConnect', '授权邮件');
    const drafts = await again('mailDrafts', { alias, turn: '3'.repeat(32) });
    assert.deepEqual(drafts.mail.items, [draft]);
    assert.ok((await owner.submit('查看草稿 ' + draft.id)).includes(body));
  } finally { owner.close(); }
});

test('trial reading: only an explicit choice is recalled and restart keeps the library but drops access and tickets', async t => {
  const root = temp(t), owner = createTrialOwner({ root }), peer = createIdentity();
  const denied = { state: 'denied' };
  const authorize = async call => {
    const pending = await call('readingConnect');
    assert.deepEqual(Object.keys(pending).sort(), ['code', 'state', 'until']);
    assert.equal(pending.state, 'pending');
    assert.match(pending.code, /^[a-f0-9]{12}$/);
    assert.deepEqual(await call('readingRecall'), pending);
    assert.match(await owner.submit('授权阅读清单 ' + pending.code), /^已授权该 DSH 页面只读查看阅读清单/);
  };
  try {
    const call = trialMailbox(root, peer);
    assert.deepEqual(await call('readingRecall'), denied);
    await authorize(call);
    const { rows } = await call('readingList', { page: 0 });
    assert.deepEqual(rows.map(r => r.title), [
      '演练 · 长文中的关键信息定位', '演练 · 小样本实验的可重复性',
      '演练 · 多轮对话中的指代消解', '演练 · 笔记检索的排序方法',
    ]);
    assert.equal(new Set(rows.map(r => r.id)).size, 4);
    for (const [index, row] of rows.entries()) {
      assert.deepEqual(Object.keys(row).sort(), ['at', 'id', 'link', 'title']);
      assert.match(row.id, /^p_[a-f0-9]{16}$/);
      assert.equal(row.link, 'https://arxiv.org/abs/' + (9912 - index) + '.00000');
      assert.ok(row.at <= Date.now() && (!index || row.at < rows[index - 1].at));
    }
    const { paper } = await call('readingRecall');
    assert.match(paper.ticket, /^[a-f0-9]{32}$/);
    assert.deepEqual(paper, { mode: 'candidates', page: 0, total: 4, ticket: paper.ticket, rows: rows.slice(0, 3) });
    const choose = { id: rows[1].id, ticket: paper.ticket };
    const chosen = await call('readingPick', choose);
    assert.equal(chosen.paper.mode, 'chosen');
    assert.deepEqual(chosen.paper.rows, [rows[1]]);
    assert.deepEqual(await call('readingPick', choose), denied);
    assert.deepEqual((await call('readingRecall')).paper.rows, [rows[1]]);
    const last = (await call('readingCandidates', { page: 1 })).paper;
    assert.equal(last.page, 1);
    assert.deepEqual(last.rows, [rows[3]]);
    const unused = { id: rows[3].id, ticket: last.ticket };

    assert.equal(await owner.restart(), true);
    const again = trialMailbox(root, peer);
    assert.deepEqual(await again('readingRecall'), denied);
    assert.deepEqual(await again('readingPick', unused), denied);
    await authorize(again);
    const fresh = (await again('readingRecall')).paper;
    assert.equal(fresh.mode, 'candidates');
    assert.deepEqual(fresh.rows, rows.slice(0, 3));
    const current = (await again('readingCandidates', { page: 1 })).paper;
    assert.deepEqual(current.rows, last.rows);
    assert.notEqual(current.ticket, unused.ticket);
    assert.deepEqual(await again('readingPick', unused), denied);
    assert.deepEqual((await again('readingPick', { ...unused, ticket: current.ticket })).paper.rows, [rows[3]]);
    assert.match(await owner.submit('移除文献 ' + rows[3].id), /^已移除本地收藏/);
    const removed = (await again('readingRecall')).paper;
    assert.equal(removed.mode, 'changed');
    assert.deepEqual(removed.rows, []);
    assert.match(await owner.submit('撤销阅读清单'), /^已撤销阅读清单访问/);
    assert.deepEqual(await again('readingRecall'), denied);
    assert.doesNotMatch(JSON.stringify(trialHealth(root)), /演练 ·|arxiv\.org|p_[a-f0-9]{16}/);
  } finally { owner.close(); }
});

test('trial launcher: rejects a missing runtime before starting DSH or a browser', async t => {
  const runtime = temp(t);
  await assert.rejects(runTrial({ runtime }), /检查 Node 24/);
  assert.deepEqual(fs.readdirSync(runtime), ['state']);
});
