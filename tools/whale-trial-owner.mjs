// In-process owner for an isolated local workspace trial. No QQ or model client.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createIdentity } from '../integrations/dsh/whale-workspace/lib/task-link.js';
import { openDatabase } from '../runtime/kernel/db.js';
import { readingPage } from '../runtime/kernel/owner-reading.js';
import { JobQueue } from '../runtime/kernel/jobs.js';
import { Outbox } from '../runtime/kernel/outbox.js';
import { createSupervisorPoll } from '../runtime/kernel/supervisor.js';
import { bindOwnerCommitments, guardDelegationDelivery } from '../runtime/kernel/owner-commitments.js';
import { isQuietNow, quietEndAt } from '../services/persona/quiet-hours.js';

const owner = '10001', session = 'private:' + owner;
const quiet = { enabled: true, start: '22:45', end: '08:15' };
const inactive = '本次试用已结束。';
const unavailable = '无法核对试用结果，请先查看“我的委托”。';

// Recompute calendar dates at each explicit fetch, including for a trial left
// open over midnight. Before the sample times, never invent a future arrival.
export function trialMailHeaders(at) {
  const arrived = (hour, minute) => Math.min(at, new Date(at).setHours(hour, minute, 0, 0));
  const header = (subject, time, sender, recipient = sender) => ({
    subject: '演练 · ' + subject, at: time,
    from: sender + '@trial.invalid', replyTo: recipient + '@trial.invalid',
  });
  return [
    header('报名表今天 17:00 截止，请确认', arrived(11, 20), 'signup'),
    header('会议变更，今天 10:00–11:00 改为线上会议', arrived(9, 40), 'meetings', 'office'),
    header('请尽快提交评审意见', arrived(9, 10), 'review'),
    header('本周阅读简报', arrived(8, 30), 'newsletter'),
    header('紧急，请确认合同截止时间', arrived(-8, 30), 'contract'),
  ];
}

// Only the catalog and reader are simulated. Real mail grants, view limits,
// saved draft references and deletion all use the normal owner service.
function trialMail(started, live) {
  const writer = createIdentity(), reader = createIdentity();
  const account = Object.freeze({ alias: 'trial', provider: 'qq', grant: randomBytes(16).toString('hex'),
    until: started + 7 * 86400000 });
  const row = Object.freeze({ ...account, owner: 'owner:' + owner, address: 'owner@trial.invalid' });
  const current = principal => live() && principal === row.owner && Date.now() >= started && Date.now() < row.until;
  const verify = source => {
    if (source !== row || !current(row.owner)) throw new Error('演练邮箱不可用。');
  };
  return {
    vault: {
      list: principal => current(principal) ? [account] : [],
      get: (principal, alias) => alias === row.alias && current(principal) ? row : null,
      box(source, purpose, value) {
        verify(source);
        return writer.seal(reader.publicKey, { grant: row.grant, purpose, value }).packet;
      },
      unbox(source, purpose, packet) {
        verify(source);
        const saved = reader.open({ from: writer.publicKey, packet });
        if (saved.grant !== row.grant || saved.purpose !== purpose) throw new Error('演练邮箱记录无效。');
        return saved.value;
      },
    },
    // Supply both adapters explicitly. Never construct an OAuth or IMAP client.
    api: Object.freeze({}),
    qqAvailable: live,
    qqReader: {
      async list(source, check) {
        verify(source);
        if (check() !== true) throw new Error('未授权演练邮箱。');
        return { items: trialMailHeaders(Date.now()), more: false };
      },
    },
  };
}

// Only explicit, isolated trial material may reach the memory vault. Never
// consult ambient configuration, or fall back to checking a daily key.
function trialMemory(base, state, options) {
  if (options == null) return null;
  const { stateDir, keyFile, checkKey } = options;
  if (Object.keys(options).sort().join(',') !== 'checkKey,keyFile,stateDir' ||
      stateDir !== state || keyFile !== path.join(path.dirname(base), 'trial-memory.key') ||
      typeof checkKey !== 'function') throw new Error('需要独立的试用记忆配置。');
  return Object.freeze({ stateDir, keyFile, checkKey });
}

export function createTrialOwner({ root, memoryOptions, publicRepository, onMemoryAnswer }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || /^[\\/]{2}/.test(root)) {
    throw new Error('需要独立的本机试用目录。');
  }
  const base = path.resolve(root), state = path.join(base, 'state'), lock = path.join(state, 'bridge.lock');
  if (base === path.dirname(base) || !fs.lstatSync(base).isDirectory() ||
      !fs.lstatSync(state).isDirectory() || path.relative(state, fs.realpathSync.native(state)) !== '' ||
      fs.readdirSync(state).length) throw new Error('需要新建的空试用状态目录。');

  const memory = trialMemory(base, state, memoryOptions);
  const pid = String(process.pid), started = Date.now();
  const db = openDatabase({ file: ':memory:' });
  let heartbeat, mailbox, identity, jobs, mailOptions, current, closed = false;
  let sequence = 0, receipt = 800000, reply = '', queue = Promise.resolve();
  const waiting = new Map();
  function retireTurns() {
    for (const pending of waiting.values()) pending.finish('本轮双端对话已结束。');
  }

  function locked() {
    try {
      const file = fs.lstatSync(lock, { bigint: true });
      return identity && file.dev === identity.dev && file.ino === identity.ino &&
        file.isFile() && file.nlink === 1n && file.size === BigInt(pid.length) &&
        fs.readFileSync(lock, 'utf8') === pid;
    } catch { return false; }
  }
  const live = () => !closed && locked();
  // Populate only this trial's fresh in-memory library. These future, zero-index
  // citations are fictional bookmarks, never opened or recorded as read.
  function seedReading() {
    const account = 'owner:' + owner;
    const sha = value => createHash('sha256').update(value).digest('hex');
    const prefix = 'whale-reading:' + sha(account) + ':';
    const samples = [
      ['9912.00000', '演练 · 长文中的关键信息定位'],
      ['9911.00000', '演练 · 小样本实验的可重复性'],
      ['9910.00000', '演练 · 多轮对话中的指代消解'],
      ['9909.00000', '演练 · 笔记检索的排序方法'],
    ];
    db.transaction(() => {
      for (const [index, [number, title]] of samples.entries()) {
        const link = 'https://arxiv.org/abs/' + number;
        const id = 'p_' + sha(link).slice(0, 16);
        const row = { id, title, link, at: started - (index + 1) * 3600000, generation: randomBytes(16).toString('hex') };
        db.run('INSERT INTO meta(key,value) VALUES(?,?)', prefix + id, JSON.stringify(row));
      }
      const { rows } = readingPage(db, account);
      if (rows.length !== samples.length || rows.some((row, index) => row.title !== samples[index][1])) {
        throw new Error('演练收藏未通过阅读清单校验。');
      }
    });
  }

  function close() {
    if (closed) return;
    retireTurns();
    closed = true;
    current = null;
    clearInterval(heartbeat);
    clearInterval(mailbox);
    db.close();
    if (locked()) fs.unlinkSync(lock);
  }

  function startGeneration() {
    if (!live()) throw new Error(inactive);
    retireTurns();
    // Retire all old callbacks before publishing a new identity. In-flight
    // mailbox work keeps its original generation check, even on this PID.
    const generation = {};
    current = generation;
    const active = () => current === generation && live();
    // No scheduler or outbox worker runs. Only direct replies are acknowledged.
    const outbox = new Outbox({ db, isReady: active, async deliver(payload, item) {
      if (!active() || item.key !== session || item.kind !== 'commitment-reply') {
        throw new Error('试用只支持本地指令回执。');
      }
      const body = guardDelegationDelivery(service, item) ?? payload.text;
      if (payload.memoryAnswer) {
        // Never let a delayed private answer become the next command’s reply.
        onMemoryAnswer?.(body);
      } else if (payload.dialogSync && !payload.dialogSync.id) {
        waiting.get(item.dedupeKey)?.finish(body);
      } else reply = body;
      return { message_id: String(++receipt) };
    } });
    const service = bindOwnerCommitments({
      publicRepository,
      cfg: { ownerQQ: owner, simulation: { commitments: { enabled: true } } },
      db, jobs, outbox, available: active, workspaceWritable: active, quietHours: quiet,
      requireAuthorization: true,
      mailOptions, memoryOptions: memory,
      quietDelay: at => isQuietNow(quiet, new Date(at)) ? quietEndAt(quiet, at) - at : 0,
      notificationSource: () => ({ commitments: quiet, life: null }),
      calendar: () => ({ at: started, revision: 'trial',
        coverage: { from: new Date(started).setHours(0, 0, 0, 0), until: new Date(started).setHours(48, 0, 0, 0) },
        intervals: [
          { start: started, end: started + 25 * 60000 },
          { start: new Date(started).setHours(34, 0, 0, 0), end: new Date(started).setHours(35, 0, 0, 0) },
          { start: new Date(started).setHours(38, 30, 0, 0), end: new Date(started).setHours(39, 30, 0, 0) },
        ] }),
    });
    const link = service.workspace;
    const beat = createSupervisorPoll({
      dir: state, guarded: false, log() { throw new Error('试用状态写入失败。'); },
      status: () => ({
        stateWritable: true, storage: true, delegations: service.summary(),
        workspacePublic: link.publicKey(), workspaceTasks: link.taskAccess,
        workspaceTaskHistory: link.historyAccess, workspaceApps: link.appAccess,
      }),
    });
    generation.service = service;
    generation.poll = () => {
      link.poll(state, active);
      if (waiting.size) {
        const scope = link.dialogSyncScope();
        for (const entry of waiting.values()) if (entry.scope !== scope) entry.finish('本轮双端对话已结束。');
      }
    };
    generation.beat = beat;
    if (!active() || !link.publicKey()) throw new Error(inactive);
    beat();
    if (!active()) throw new Error(inactive);
  }

  try {
    fs.writeFileSync(lock, pid, { flag: 'wx', mode: 0o600 });
    identity = fs.lstatSync(lock, { bigint: true });
    jobs = new JobQueue({ db });
    mailOptions = trialMail(started, live);
    seedReading();
    startGeneration();
    // Only one timer owns each file. Never leave a superseded poll running.
    heartbeat = setInterval(() => {
      try { if (live()) current.beat(); else close(); } catch { close(); }
    }, 1500);
    mailbox = setInterval(() => current?.poll(), 65);
    heartbeat.unref();
    mailbox.unref();
  } catch (error) {
    close();
    throw error;
  }

  async function handle(text) {
    if (!live()) return inactive;
    if (typeof text !== 'string' || !text.trim() || text.length > 512 || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text)) {
      return '请发送一条不超过 512 字的单行文字。';
    }
    reply = '';
    const messageId = String(++sequence);
    const generation = current;
    const incoming = {
      kind: 'private', key: session, messageId,
      event: { post_type: 'message', message_type: 'private', user_id: owner, message_id: messageId,
        time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] },
    };
    const scope = generation.service.workspace.dialogSyncScope();
    // A mobile decision is handled inside handle(), before the generic
    // conversation fallback. Bind its reply before dispatch, just like the
    // private bridge, without sharing a slot with a late model answer.
    const key = 'commitment-reply:' + createHash('sha256').update(session + '/' + messageId).digest('hex');
    let decision, handled;
    if (scope) waiting.set(key, { scope, finish(value) { decision ??= value; } });
    try {
      handled = await generation.service.handle({ ...incoming, scope });
    } finally {
      if (scope) waiting.delete(key);
    }
    if (generation !== current || !live()) return inactive;
    generation.beat();
    if (!handled && scope && !text.trimStart().startsWith('/')) {
      // A late model reply must never satisfy a different trial command.
      const answer = new Promise(resolve => {
        const finish = value => { clearTimeout(timer); waiting.delete(key); resolve(value); };
        const timer = setTimeout(() => finish('本轮未收到回答，请核对配对页面。'), 45000);
        waiting.set(key, { finish, scope });
        try { generation.service.dialogInput({ ...incoming, scope }); }
        catch { finish(unavailable); }
      });
      return { answer };
    }
    if (!handled) return '试用只处理本地指令。可发送“我的委托”或“委托 明天 10:00 整理材料”。';
    return decision || reply || unavailable;
  }
  function submit(text) {
    // Never let a later line pick up the preceding command's reply.
    const pending = queue.then(() => handle(text)).catch(() => closed ? inactive : unavailable);
    // Serialize commands without retaining a private preview or its code in the idle queue.
    queue = pending.then(() => { reply = ''; });
    return pending.then(result => result.answer ?? result);
  }
  function restart() {
    if (arguments.length) return Promise.resolve(false);
    const pending = queue.then(() => {
      startGeneration();
      return true;
    }).catch(() => {
      close();
      return false;
    });
    queue = pending.then(() => undefined);
    return pending;
  }
  return { submit, restart, close };
}
