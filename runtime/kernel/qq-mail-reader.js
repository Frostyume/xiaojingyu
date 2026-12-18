import { mailAddress, displayMailText } from './mail-api.js';
import { loadQqImap } from './qq-mail-runtime.js';

const host = 'imap.qq.com';
const maxTime = 12000;
const windowSize = 100;
const uint32 = value => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
const failure = () => new Error('无法核对 QQ 邮箱，请在本机检查连接和授权。');
const requireValue = ok => { if (!ok) throw failure(); };

function summary(message) {
  const header = message.envelope;
  const at = message.internalDate instanceof Date ? message.internalDate.getTime() : NaN;
  requireValue(Number.isSafeInteger(at) && at > 0 && at < 253402300800000);
  requireValue(header && typeof header === 'object' && !Array.isArray(header) &&
    (header.subject == null || (typeof header.subject === 'string' && header.subject.length <= 8192)));
  const single = values => Array.isArray(values) && values.length === 1 ? mailAddress(values[0]?.address) : null;
  const from = single(header.from);
  return { from, replyTo: from ? single(header.replyTo) : null,
    subject: displayMailText(header.subject, 120) || '（无主题）', at };
}

async function unread(client, verify, exists, uidNext) {
  if (!exists) return { items: [], more: false };
  // The sequence range bounds the number of matches even when UIDs have
  // large holes. UID SEARCH returns stable IDs, never fetch by sequence.
  const first = Math.max(1, exists - windowSize + 1);
  verify();
  const matches = await client.search({ seq: first + ':' + exists, seen: false, deleted: false },
    { uid: true, strict: true });
  verify();
  requireValue(Array.isArray(matches) && matches.length <= exists - first + 1 &&
    new Set(matches).size === matches.length);
  for (const uid of matches) requireValue(uint32(uid) && (!uidNext || uid < uidNext));
  const uids = [...matches].sort((a, b) => b - a).slice(0, 5);
  if (!uids.length) return { items: [], more: false };
  const rows = new Map();
  verify();
  for await (const row of client.fetch(uids.join(','), {
    uid: true, flags: true, envelope: true, internalDate: true
  }, { uid: true })) {
    verify();
    requireValue(uids.includes(row.uid) && !rows.has(row.uid) && uint32(row.seq) &&
      row.seq >= first && row.seq <= exists && row.flags instanceof Set && row.flags.size <= 128);
    const flags = [...row.flags];
    requireValue(flags.every(flag => typeof flag === 'string' && flag.length <= 256));
    const skip = flags.some(flag => /^\\(?:seen|deleted)$/i.test(flag));
    rows.set(row.uid, { seq: row.seq, item: skip ? null : summary(row) });
  }
  verify();
  requireValue(rows.size === uids.length);
  const ordered = uids.map(uid => rows.get(uid));
  requireValue(ordered.every((row, i) => !i || row.seq < ordered[i - 1].seq));
  return { items: ordered.map(row => row.item).filter(Boolean), more: matches.length > 5 };
}

export function createQqReader({ load = loadQqImap, timeoutMs = maxTime } = {}) {
  async function run(account, check, read) {
    let client, timer, stopped = false;
    const duration = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, maxTime) : 0;
    const deadline = performance.now() + duration;
    let interrupt;
    const cancelled = new Promise((_, reject) => {
      interrupt = () => { if (!stopped) { stopped = true; reject(failure()); } };
      timer = setTimeout(interrupt, duration);
    });
    const guard = () => {
      try {
        if (!stopped && performance.now() < deadline && check() === true && performance.now() < deadline &&
            !client?.isClosed && (!client || client.stats().received <= 256 * 1024)) return;
      } catch { /* Never retain an exception carrying account or connection details. */ }
      interrupt();
      throw failure();
    };
    async function work() {
      const { provider, address, authorizationCode } = account;
      requireValue(provider === 'qq' && typeof address === 'string' && address.endsWith('@qq.com') &&
        mailAddress(address) === address && typeof authorizationCode === 'string' && /^[a-zA-Z0-9]{8,128}$/.test(authorizationCode));
      guard();
      const Base = load();
      // ImapFlow 2.12.2 dispatches all commands through exec, including its
      // automatic FETCH retry on ETHROTTLE. Limit each command before dispatch.
      const remaining = new Map([['CAPABILITY', 2], ['ID', 2], ['LOGIN', 1], ['NAMESPACE', 1],
        ['LIST', 2], ['LSUB', 1], ['EXAMINE', 1], ['UID SEARCH', read ? 1 : 0], ['UID FETCH', read ? 1 : 0]]);
      let responses = 0;
      class InboxClient extends Base {
        exec(command, ...args) {
          guard();
          const left = remaining.get(command);
          const beforeLogin = command === 'CAPABILITY' || command === 'ID' || command === 'LOGIN';
          if (!left || (!beforeLogin && (remaining.get('LOGIN') !== 0 || this.authenticated !== true))) {
            interrupt();
            throw failure();
          }
          remaining.set(command, left - 1);
          return super.exec(command, ...args);
        }
        // An IMAP command can be queued or split across continuations.
        write(chunk) {
          guard();
          return super.write(chunk);
        }
        // The public response event only covers tagged completions. Count
        // every framed response, including unsolicited and untagged data.
        async handleResponse(frame) {
          if (stopped || ++responses > 128 || this.stats().received > 256 * 1024 || performance.now() >= deadline) {
            interrupt();
            return false;
          }
          return super.handleResponse(frame);
        }
      }
      client = new InboxClient({
        host, port: 993, servername: host, secure: true, tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
        auth: { user: address, pass: authorizationCode, loginMethod: 'LOGIN' },
        logger: false, logRaw: false, emitLogs: false, disableCompression: true, disableAutoIdle: true,
        disableBinary: true, disableAutoEnable: true, disableIMAP4rev2: true,
        connectionTimeout: duration, greetingTimeout: duration, socketTimeout: duration,
        maxLineLength: 32768, maxLiteralSize: 16384, maxResponseSize: 65536, maxResponseTokens: 4096
      });
      for (const name of ['error', 'close', 'expunge', 'mailboxClose', 'exists']) client.on(name, interrupt);
      guard();
      await client.connect();
      guard();
      // A PREAUTH greeting is not evidence that the supplied code worked.
      requireValue(client.authenticated === true && client.usable === true && remaining.get('LOGIN') === 0);
      const box = await client.mailboxOpen('INBOX', { readOnly: true });
      const { uidValidity, exists, uidNext } = box;
      requireValue(remaining.get('EXAMINE') === 0 && typeof uidValidity === 'bigint' && uidValidity > 0n &&
        uidValidity <= 0xffffffffn && (exists === 0 || uint32(exists)) &&
        (uidNext == null || (uint32(uidNext) && uidNext > exists)));
      const verify = () => {
        guard();
        requireValue(client.usable === true && client.mailbox === box && box.path === 'INBOX' && box.readOnly === true &&
          box.uidValidity === uidValidity && box.exists === exists);
      };
      verify();
      const result = read ? await unread(client, verify, exists, uidNext) : true;
      verify();
      return result;
    }
    try {
      return await Promise.race([cancelled, work()]);
    } catch { throw failure(); }
    finally {
      stopped = true;
      clearTimeout(timer);
      // Do not issue CLOSE (which may expunge), LOGOUT, or any recovery command.
      try { client?.close(); } catch {}
    }
  }
  return {
    verify: (account, check) => run(account, check, false),
    list: (account, check) => run(account, check, true)
  };
}
