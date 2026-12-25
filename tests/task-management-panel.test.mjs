import test from 'node:test';
import assert from 'node:assert/strict';
import { mounted } from './whale-dialog-fixture.mjs';

const id = 'c_' + 'a'.repeat(16), revision = 'b'.repeat(64);
const grant = Date.now() + 800000;
const reply = value => ({ ok: true, value });
const rpcRequests = target => target.filter(r => r.method !== 'consoleImage');
const themeArtPath = /^\/live-assets\/whale-theme-(hero|ribbon|pendant|hourglass|whale|lantern)\.png$/;
const view = (extra = {}) => reply({
  state: 'ready', until: grant, remainingMs: 29500, page: 2, readOnly: false, total: 11,
  items: [{ id, goal: '最新标题', status: 'active', cadence: 'once', next: '2032-03-02 14:30',
    actions: ['complete', 'reschedule', 'pause', 'cancel'], revision, acceptance: '读完这一章' }], ...extra,
});
async function open(t) {
  const ui = mounted(t);
  await ui.answer(reply({ state: 'snapshot', at: Date.now(), taskAccess: true, writable: true, remainingMs: 30000 }));
  ui.press('连接对话');
  const first = ui.requests.at(-1).body.view;
  await ui.answer(reply({ state: 'ready', until: grant - 1, remainingMs: 120000,
    dialog: { model: 'offline', messages: [{ role: 'assistant', text: '记录', cards: [
      { kind: 'task', id, title: '早先的标题', detail: '历史记录' }] }] } }));
  const request = () => ui.requests.at(-1).body.request;
  const field = ui.root.querySelector('textarea');
  field.value = '保留草稿';
  ui.press('管理委托');
  const mountImages = ui.requests.filter(r => r.method === 'consoleImage');
  assert.equal(mountImages.length, 6);
  assert.ok(mountImages.every(r => themeArtPath.test(r.body.path)));
  assert.equal(rpcRequests(ui.requests).length, 2);
  assert.equal(ui.find('确认完成'), undefined);
  ui.press('申请任务授权');
  const task = ui.requests.at(-1).body.view;
  assert.notEqual(first, task);
  assert.deepEqual(request(), { op: 'connect' });
  await ui.answer(reply({ state: 'pending', code: '1'.repeat(12), until: grant, remainingMs: 90000 }));
  assert.ok(ui.find('授权任务台 ' + '1'.repeat(12)));
  ui.press('检查任务授权');
  assert.deepEqual(request(), { op: 'locate', id });
  return { ...ui, field, request, task };
}

test('chat task: separate task authority, fresh revision, explicit completion and new location', async t => {
  const ui = await open(t);
  await ui.answer(view());
  assert.ok(ui.find('委托 · 当时状态'));
  assert.ok(ui.find('历史记录'));
  assert.ok(ui.find('最新标题'));
  ui.press('确认完成');
  assert.equal(ui.request().op, 'locate');
  const stale = ui.find('标记为完成');
  stale.onclick();
  stale.onclick();
  assert.equal(rpcRequests(ui.requests).length, 5);
  assert.deepEqual(ui.request(), { op: 'complete', page: 2, id, revision });
  await ui.answer(view({ result: 'saved', items: [], page: 1 }));
  assert.deepEqual(ui.request(), { op: 'locate', id });
  await ui.answer(view({ page: 0, items: [{ ...view().value.items[0], status: 'done', next: '', actions: [] }] }));
  assert.ok(ui.find('已完成'));
  assert.equal(ui.find('确认完成'), undefined);
  ui.press('关闭详情');
  assert.ok(ui.find('委托 · 本次操作'));
  assert.ok(ui.find('已标记为完成'));
  assert.equal(ui.find('历史记录'), undefined);
  assert.equal(ui.find('最新标题'), undefined);
  assert.equal(ui.field.value, '保留草稿');
  ui.press('管理委托');
  assert.deepEqual(ui.request(), { op: 'locate', id });
  assert.ok(rpcRequests(ui.requests).slice(2).every(r => r.body.view === ui.task));
});

test('chat task: reschedule carries the reviewed time and conflicts cannot be confirmed twice', async t => {
  const ui = await open(t);
  await ui.answer(view());
  ui.press('改期');
  const field = ui.root.querySelector('input');
  field.value = '2032-03-03T09:15';
  field.reportValidity = () => true;
  const stale = ui.find('确认改期');
  stale.onclick();
  assert.deepEqual(ui.request(), { op: 'reschedule', time: '2032-03-03 09:15', page: 2, id, revision });
  assert.equal(field.value, '');
  await ui.answer(view({ result: 'changed' }));
  assert.ok(ui.find('本次未修改'));
  assert.ok(ui.find('历史记录'));
  assert.equal(ui.find('已改期'), undefined);
  stale.onclick();
  assert.equal(rpcRequests(ui.requests).length, 5);
  ui.press('查看最新状态');
  await ui.answer(view({ until: grant + 1 }));
  assert.equal(ui.find('最新标题'), undefined);
  assert.equal(ui.find('确认完成'), undefined);
});

test('chat task: read-only, mismatched, stale and duplicate rows offer no controls', async t => {
  const ui = await open(t);
  const item = view().value.items[0];
  for (const data of [{ readOnly: true }, { items: [{ ...item, id: 'c_' + 'f'.repeat(16) }] },
    { remainingMs: 0 }, { items: [item, item] }, { items: [{ ...item, revision: 'bad' }] }]) {
    await ui.answer(view(data));
    assert.equal(ui.find('确认完成'), undefined);
    assert.equal(ui.find('取消委托'), undefined);
    ui.press('关闭详情');
    ui.press('管理委托');
  }
});

test('chat task: a late write receipt never restores a closed dialog or repeats the command', async t => {
  const ui = await open(t);
  await ui.answer(view());
  ui.press('暂停');
  ui.press('确认暂停');
  const call = ui.requests.at(-1);
  ui.press('关闭详情');
  assert.equal(call.signal.aborted, true);
  await ui.answer(view({ result: 'saved' }));
  assert.equal(ui.find('最新标题'), undefined);
  assert.ok(ui.find('结果尚未核对，请重新查看委托。'));
  assert.equal(rpcRequests(ui.requests).length, 5);
  ui.press('管理委托');
  ui.press('我的日程');
  assert.ok(ui.requests.at(-1).signal.aborted);
  await ui.answer(view());
  assert.equal(ui.find('最新标题'), undefined);
});
