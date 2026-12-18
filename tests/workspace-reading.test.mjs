import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validRequest, createIdentity, requestFile, answerFile } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { bindOwnerCommitments } from '../runtime/kernel/owner-commitments.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { createReadingWorkspace } from '../runtime/kernel/workspace-reading.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const minute = 60000;
const denied = { state: 'denied' };

function fixture(t) {
  const db = openDatabase({ file: ':memory:' });
  t.after(() => db.close());
  const state = { at: Date.now(), owner: 'owner:7', enabled: true };
  const view = createReadingWorkspace({
    db, now: () => state.at, owner: () => state.owner, allowed: () => state.enabled,
  });
  const request = (peer = 'one') => view.execute(peer, { op: 'readingConnect' });
  const list = (page = 0, peer = 'one') => view.execute(peer, { op: 'readingList', page });
  const close = (peer = 'one') => view.execute(peer, { op: 'readingClose' });
  const approve = (peer = 'one') => view.consent('授权阅读清单 ' + request(peer).code, state.at, 'msg');
  function add(n, owner = state.owner) {
    const link = 'https://arxiv.org/abs/2601.' + String(n).padStart(5, '0');
    const id = 'p_' + sha(link).slice(0, 16);
    const row = { id, title: '阅读 ' + n, link, at: state.at - n };
    db.run('INSERT INTO meta(key, value) VALUES (?, ?)', 'whale-reading:' + sha(owner) + ':' + id,
      JSON.stringify({ ...row, hidden: 'not for the page' }));
    return row;
  }
  return { view, db, state, request, list, close, approve, add };
}

test('separate consent, private pagination and no extra storage or fields', t => {
  const { view, db, state, request, list, approve, add } = fixture(t);
  const rows = Array.from({ length: 6 }, (_, n) => add(n + 1));
  add(7, 'owner:8');
  const before = db.all('SELECT * FROM meta ORDER BY key');
  assert.deepEqual(list(), denied);
  const pending = request();
  assert.deepEqual(pending, { state: 'pending', code: pending.code, until: state.at + 2 * minute });
  assert.match(pending.code, /^[0-9a-f]{12}$/);
  assert.deepEqual(list(), pending);
  assert.deepEqual(request('other'), { state: 'busy' });
  assert.deepEqual(list(0, 'other'), denied);
  assert.equal(view.consent('授权任务台 ' + pending.code, state.at, 'msg').id, undefined);
  assert.equal(view.consent('授权阅读清单 ' + pending.code, state.at - 1000, 'msg').id, undefined);
  assert.equal(view.consent('授权阅读清单 ' + pending.code, state.at + 1000, 'msg').id, undefined);
  const grant = approve();
  assert.equal(view.active(grant.id), false);
  assert.deepEqual(list(), pending);
  grant.committed();
  assert.equal(view.active(grant.id), true);
  const first = { state: 'ready', until: state.at + 15 * minute, total: 6, page: 0, rows: rows.slice(0, 5) };
  assert.deepEqual(request(), first);
  assert.deepEqual(list(1), { ...first, page: 1, rows: rows.slice(5) });
  assert.deepEqual(list(0, 'other'), denied);
  assert.deepEqual(db.all('SELECT * FROM meta ORDER BY key'), before);
  assert.equal(view.consent('授权阅读清单 ' + pending.code, state.at, 'msg').id, undefined);
  for (const body of [{ op: 'readingList' }, { op: 'readingList', page: -1 }, { op: 'readingList', page: 20 },
    { op: 'readingList', page: '0' }, { op: 'readingList', page: 0, owner: 'owner:8' },
    { op: 'readingConnect', page: 0 }, { op: 'appRead' }, { op: 'list', page: 0 }, { op: 'readingDelete' }]) {
    assert.deepEqual(view.execute('one', body), denied);
  }
});

test('locating a saved item uses one owner-only snapshot, including missing and removed entries', t => {
  const { view, db, state, request, close, approve, add } = fixture(t);
  const rows = Array.from({ length: 12 }, (_, n) => add(n + 1));
  const other = add(13, 'owner:8');
  const id = rows[10].id;
  const locate = (id, page = 0, peer = 'one') => view.execute(peer, { op: 'readingLocate', page, id });
  assert.deepEqual(locate(id), denied);
  const pending = request();
  assert.deepEqual(locate(id), pending);
  approve().committed();
  assert.deepEqual(locate(id, 0, 'other'), denied);
  const read = db.all.bind(db);
  let reads = 0;
  db.all = (...args) => { reads++; return read(...args); };
  const expected = { state: 'ready', until: state.at + 15 * minute, total: 12 };
  assert.deepEqual(locate(id), { ...expected, found: true, page: 2, rows: rows.slice(10) });
  assert.equal(reads, 1);
  assert.deepEqual(locate(other.id, 1), { ...expected, found: false, page: 1, rows: rows.slice(5, 10) });
  db.run('DELETE FROM meta WHERE key=?', 'whale-reading:' + sha(state.owner) + ':' + id);
  assert.deepEqual(locate(id, 19), { ...expected, total: 11, found: false, page: 2, rows: [rows[11]] });
  assert.equal(reads, 3);
  close();
  assert.deepEqual(locate(id), denied);
  assert.equal(reads, 3);
});

test('readingLocate validates both RPC boundaries and discards a result if the owner changes', t => {
  const { view, db, state, approve, add } = fixture(t);
  const { id } = add(1);
  approve().committed();
  const valid = { op: 'readingLocate', page: 0, id };
  assert.equal(validRequest(valid), true);
  for (const bad of [{ ...valid, owner: state.owner }, { op: valid.op, id }, { ...valid, page: 20 },
    { ...valid, page: -1 }, { ...valid, page: '0' }, { ...valid, id: [id] }, { ...valid, id: '复现文献 ' + id },
    { ...valid, id: id.toUpperCase() }, { ...valid, id: id + 'a' }, { ...valid, id: id.slice(1) }]) {
    assert.equal(validRequest(bad), false);
    assert.deepEqual(view.execute('one', bad), denied);
  }
  const read = db.all.bind(db);
  db.all = (...args) => { state.owner = 'owner:8'; return read(...args); };
  assert.deepEqual(view.execute('one', valid), denied);
  state.owner = 'owner:7';
  assert.deepEqual(view.execute('one', valid), denied);
});

test('only the current page can close a grant, later consent supersedes it and revocation is final', t => {
  const { view, list, close, approve, request, state } = fixture(t);
  const first = approve();
  first.committed();
  assert.deepEqual(close('other'), { state: 'closed' });
  assert.equal(view.active(first.id), true);
  assert.deepEqual(list().rows, []);
  const next = approve('other');
  next.committed();
  assert.equal(view.active(first.id), false);
  assert.deepEqual(list(), denied);
  assert.equal(view.active(next.id), true);
  view.consent('撤销阅读清单');
  next.committed();
  assert.deepEqual(list(0, 'other'), denied);
  const stale = approve();
  close();
  request();
  stale.committed();
  assert.equal(view.active(stale.id), false);
  state.at += 2 * minute;
  view.expire();
  assert.deepEqual(list(), denied);
  const last = approve();
  last.committed();
  close();
  assert.equal(view.active(last.id), false);
});

test('expiry, rollback, permission and owner changes invalidate pending and committed access', t => {
  const { view, list, approve, state } = fixture(t);
  const pending = approve();
  state.at += 2 * minute;
  pending.committed();
  assert.deepEqual(list(), denied);
  for (const revoke of [
    () => { state.at += 15 * minute; },
    () => { state.at -= 1; },
    () => { state.enabled = false; },
    () => { state.owner = 'owner:8'; },
    () => view.reset(),
  ]) {
    const grant = approve();
    grant.committed();
    state.at += 1000;
    assert.equal(view.active(grant.id), true);
    revoke();
    view.expire();
    state.enabled = true;
    state.owner = 'owner:7';
    state.at += 2000;
    assert.equal(view.active(grant.id), false);
    assert.deepEqual(list(), denied);
  }
});

test('a read failure or lost permission during query cannot return private data', t => {
  const { view, db, list, approve, add, state } = fixture(t);
  add(1);
  const read = db.all.bind(db);
  for (const interrupt of [() => { state.enabled = false; }, () => { throw new Error('private details'); }]) {
    const grant = approve();
    grant.committed();
    db.all = (...args) => { interrupt(); return read(...args); };
    assert.deepEqual(list(), denied);
    state.enabled = true;
    assert.equal(view.active(grant.id), false);
  }
});

const recall = { op: 'readingRecall' };
const candidates = page => ({ op: 'readingCandidates', page });
const pick = (id, ticket) => ({ op: 'readingPick', id, ticket });
const rowKey = (owner, id) => 'whale-reading:' + sha(owner) + ':' + id;
const rpc = f => (body, peer = 'one') => f.view.execute(peer, body);

function paper(f, result, mode, rows, page = 0, total = rows.length) {
  const ticket = result.paper?.ticket;
  assert.match(ticket, /^[0-9a-f]{32}$/);
  assert.deepEqual(result, { state: 'ready', until: f.until, paper: { mode, rows, page, total, ticket } });
  return ticket;
}

function authorize(f) {
  f.approve().committed();
  f.until = f.state.at + 15 * minute;
}

test('paper recall is independent, scoped, read-only and paged by save time without repository links', t => {
  const f = fixture(t), run = rpc(f);
  const rows = Array.from({ length: 3 }, (_, i) => f.add(i + 2));
  f.add(1, 'owner:8');
  for (const link of ['https://github.com/org/name', 'https://doi.org/10.1234/sample']) {
    const id = 'p_' + sha(link).slice(0, 16);
    const row = { id, title: 'Sample', link, at: f.state.at };
    f.db.run('INSERT INTO meta(key,value) VALUES(?,?)', rowKey(f.state.owner, id),
      JSON.stringify({ ...row, generation: '1'.repeat(32) }));
    if (link.includes('doi.org')) rows.unshift(row);
  }
  const before = f.db.all('SELECT * FROM meta ORDER BY key');
  assert.deepEqual(run(recall), denied);
  const pending = f.request();
  assert.deepEqual(run(recall), pending);
  assert.deepEqual(run(recall, 'other'), denied);
  assert.deepEqual(run({ ...recall, page: 0 }), denied);
  assert.deepEqual(run(pick(rows[0].id, 'a'.repeat(32))), denied);
  assert.deepEqual(run(candidates(0)), denied);
  authorize(f);
  f.state.at += 1000;
  const first = paper(f, run(recall), 'candidates', rows.slice(0, 3), 0, 4);
  const last = paper(f, run(candidates(33)), 'candidates', rows.slice(3), 1, 4);
  assert.notEqual(first, last);
  assert.deepEqual(run(pick(rows[0].id, first)), denied);
  assert.deepEqual(run(pick(rows[0].id, last)), denied);
  assert.deepEqual(run(pick(rows[3].id, last), 'other'), denied);
  const chosen = paper(f, run(pick(rows[3].id, last)), 'chosen', rows.slice(3));
  assert.notEqual(last, chosen);
  assert.deepEqual(run(pick(rows[3].id, last)), denied);
  assert.deepEqual(run(pick(rows[3].id, chosen)), denied);
  assert.notEqual(paper(f, run(recall), 'chosen', rows.slice(3)), chosen);
  const next = paper(f, run(candidates(0)), 'candidates', rows.slice(0, 3), 0, 4);
  assert.equal(f.list().total, 5);
  assert.deepEqual(run(pick(rows[0].id, next)), denied);
  paper(f, run(recall), 'chosen', rows.slice(3));
  paper(f, run(pick(rows[0].id, run(candidates(0)).paper.ticket)), 'chosen', [rows[0]]);
  assert.deepEqual(f.db.all('SELECT * FROM meta ORDER BY key'), before);
});

test('legacy and generated saves cannot be silently replaced, revived or selected from a changed page', t => {
  const f = fixture(t), run = rpc(f);
  authorize(f);
  paper(f, run(candidates(33)), 'candidates', []);
  const first = f.add(1), chosen = f.add(2);
  const key = rowKey(f.state.owner, chosen.id);
  const write = generation => f.db.run('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', key,
    JSON.stringify({ ...chosen, generation }));
  // Legacy rows lack a generation. A new save of the same URL, even at
  // the same millisecond, must not inherit the selection.
  paper(f, run(pick(chosen.id, run(recall).paper.ticket)), 'chosen', [chosen]);
  write('1'.repeat(32));
  const expired = paper(f, run(recall), 'changed', []);
  assert.deepEqual(run(pick(first.id, expired)), denied);
  write(undefined);
  paper(f, run(recall), 'changed', []);
  write('1'.repeat(32));
  const old = run(candidates(0)).paper.ticket;
  write('2'.repeat(32));
  paper(f, run(pick(chosen.id, old)), 'changed', []);
  assert.deepEqual(run(pick(chosen.id, old)), denied);
  paper(f, run(pick(chosen.id, run(candidates(0)).paper.ticket)), 'chosen', [chosen]);
  f.add(3);
  paper(f, run(recall), 'chosen', [chosen]);
  f.db.run('DELETE FROM meta WHERE key=?', key);
  paper(f, run(recall), 'changed', []);
  const moved = run(candidates(0)).paper.ticket;
  write('3'.repeat(32));
  paper(f, run(pick(first.id, moved)), 'changed', []);
  paper(f, run(recall), 'changed', []);
});

test('paper RPC shape, ticket lifetime and identity are checked on both sides of the read', t => {
  const f = fixture(t), run = rpc(f);
  const row = f.add(1);
  authorize(f);
  const ticket = run(recall).paper.ticket;
  const valid = pick(row.id, ticket);
  for (const body of [recall, candidates(0), candidates(33), valid]) {
    assert.equal(validRequest(body), true);
    assert.equal(validRequest(body, true), true);
  }
  for (const body of [{ ...recall, page: 0 }, candidates(-1), candidates(34), candidates('1'), candidates(1.5),
    { ...valid, owner: 'owner:7' }, pick(row.id, 'A'.repeat(32)), pick(row.id, [ticket]), pick([row.id], ticket),
    pick('p_A' + '0'.repeat(15), ticket), pick(row.id, ticket.slice(1))]) {
    assert.equal(validRequest(body), false);
    assert.equal(validRequest(body, true), false);
    assert.deepEqual(run(body), denied);
  }
  const read = f.db.all.bind(f.db);
  f.db.all = (...args) => { const rows = read(...args); f.state.owner = 'owner:8'; return rows; };
  assert.deepEqual(run(valid), denied);
  f.db.all = read;
  f.state.owner = 'owner:7';
  for (const end of [
    () => f.view.consent('撤销阅读清单'),
    () => f.close(),
    () => { f.state.at = f.until; },
    () => f.view.reset(),
  ]) {
    authorize(f);
    assert.deepEqual(run(valid), denied);
    const next = paper(f, run(recall), 'candidates', [row]);
    paper(f, run(pick(row.id, next)), 'chosen', [row]);
    end();
    assert.deepEqual(run(recall), denied);
  }
});

test('an owner switch observed between encrypted mailbox polls drops both the reading grant and selection', t => {
  const f = fixture(t), row = f.add(1);
  const { db, state } = f, now = () => state.at;
  const cfg = { ownerQQ: '7', simulation: { commitments: { enabled: true } } };
  const outbox = new Outbox({ db, now, isReady: () => false, deliver() { assert.fail('unexpected send'); } });
  const service = bindOwnerCommitments({ cfg, db, now, jobs: new JobQueue({ db, now }), outbox,
    available: () => true, workspaceWritable: () => true, quietHours: { enabled: false }, quietDelay: () => 0,
    requireAuthorization: true });
  const { workspace } = service;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-reading-'));
  const request = path.join(dir, requestFile), answer = path.join(dir, answerFile);
  t.after(() => {
    for (const file of [request, answer]) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  const peer = createIdentity();
  let serial = 0;
  function ask(body) {
    const nonce = (++serial).toString(16).padStart(32, '0');
    const packet = peer.seal(workspace.publicKey(), { at: now(), nonce, body });
    fs.writeFileSync(request, JSON.stringify(packet), { flag: 'wx' });
    workspace.poll(dir, () => true);
    const result = peer.open(JSON.parse(fs.readFileSync(answer, 'utf8')));
    assert.equal(result.nonce, nonce);
    return result.reply;
  }
  function connect() {
    const pending = ask({ op: 'readingConnect' });
    assert.equal(pending.state, 'pending');
    workspace.readingConsent('授权阅读清单 ' + pending.code, now(), String(serial)).committed();
    f.until = now() + 15 * minute;
  }
  connect();
  service.summary();
  const ticket = paper(f, ask(recall), 'candidates', [row]);
  paper(f, ask(pick(row.id, ticket)), 'chosen', [row]);
  cfg.ownerQQ = '8';
  service.summary();
  cfg.ownerQQ = '7';
  assert.deepEqual(ask(recall), denied);
  connect();
  paper(f, ask(recall), 'candidates', [row]);
  assert.deepEqual(ask(pick(row.id, ticket)), denied);
});
