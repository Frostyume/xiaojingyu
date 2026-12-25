import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDesktopModel, desktopAttachment, desktopImageAttachment } from './workspace-dialog-model.js';
import { createWhaleTools } from './whale-tools.js';
import { answerFile, createIdentity, desktopProposalTools, desktopReadTools, isPublicKey, maxAge,
  postRequest, smallFile, validDesktopToolBody, validDesktopToolFields } from './task-link.js';

// Compare only two literal fields with the specific local tool receipt used
// by this turn. Never serialize the receipt, timezone or answer in diagnostics.
function clockMatch(receipt, answer) {
  const unknown = { minute: false, weekday: false };
  let clock;
  try { clock = JSON.parse(receipt); } catch { return unknown; }
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock?.time) ||
      !/^星期[一二三四五六日]$/.test(clock?.weekday)) return unknown;
  const plain = answer.normalize('NFKC').replaceAll('**', '').replace(/\s+/gu, ' ');
  if (/不是|并非|不确定|无法核实|可能|假设|例如|比如/u.test(plain)) return unknown;
  const sentences = plain.split(/[。！!；;\n]/u);
  if (sentences.some(s => s.includes('?') && /\d:\d|星期|周[一二三四五六日天]|礼拜/u.test(s))) return unknown;
  const days = [...plain.matchAll(/(?:星期|周|礼拜) *([一二三四五六日天1-7])/gu)];
  const times = [...plain.matchAll(/(?<![\d+\-]|\d:)(\d{1,2}):(\d\d)(?::\d\d)?(?![\d:])/gu)];
  const periods = [...plain.matchAll(/上午|下午|中午|凌晨|傍晚|晚上|早上/gu)];
  const hour = Number(times[0]?.[1]);
  const period = periods[0]?.[0];
  const consistent = !period || (periods.length === 1 && (
    period === '凌晨' ? hour <= 5 :
    /上午|早上/u.test(period) ? hour >= 5 && hour < 12 :
    period === '中午' ? hour >= 11 && hour <= 13 :
    /下午|傍晚/u.test(period) ? hour >= 13 && hour <= 19 : hour >= 18 && hour <= 23));
  const ambiguous = !consistent || /(?:[ap]\.?m\.?\b|\d *[时点])/iu.test(plain);
  return {
    minute: !ambiguous && times.length === 1 &&
      times[0][1].padStart(2, '0') + ':' + times[0][2] === clock.time.slice(0, 5),
    weekday: days.length === 1 && days[0][1].replace('天', '日') === clock.weekday.at(-1)
  };
}

const opaque = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const fail = code => ({ ok: false, error: { code, message: code, details: {} } });
const keys = {
  diagnostics: 'op,view', send: 'epoch,op,text,turn,view', read: 'op,view', stop: 'epoch,op,turn,view', clear: 'epoch,op,view',
  resume: 'epoch,messages,op,turn,view', decide: 'accept,epoch,id,op,turn,view',
  copies: 'epoch,op,view', saveCopy: 'epoch,op,serialized,view',
  loadCopy: 'epoch,id,op,view', deleteCopy: 'epoch,id,op,view',
};
const cardText = (value, max) => typeof value === 'string' && value.length >= 1 && value.length <= max &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\u2028\u2029]/u.test(value);
const dialogCodes = new Set(['busy', 'overlap', 'timeout', 'turn-failed', 'rejected', 'aborted', 'unavailable']);
const dialogDefaultText = {
  busy: '当前有一轮对话正在进行，请稍后再试。',
  overlap: '上一轮对话尚未结束，请稍后再试。',
  timeout: '模型响应超时，请稍后再试。',
  'turn-failed': '本轮回复生成失败，请稍后重试。',
  rejected: '本轮请求未被受理，请稍后重试。',
  aborted: '本轮对话已中断。',
  unavailable: '对话服务暂时不可用，请稍后重试。',
};
const unsafeDetail = /error|stack|sqlite|enoent|eacces|eperm|private:|owner:|bearer\s|token|secret|password|api[_-]?key|\.js:\d+|\\\\|(?:[a-z]:\\)|\/home\/|\/users\//iu;
const safeDialogReason = (value, fallback) => {
  const text = typeof value === 'string' ? value.slice(0, 200) : '';
  return cardText(text, 200) && !unsafeDetail.test(text) ? text : fallback;
};
const safeDialogCode = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/i.test(value) && !/error/i.test(value)
  ? value : 'unavailable';
const personalProposalNames = new Set(desktopProposalTools);
const personalReadNames = new Set(desktopReadTools);
const proposalCardLimit = 120000;

// Minimal schema for the desktop personal-agent tools. Authority stays in the
// host: the model only proposes arguments, never writes directly.
const toolSchema = (properties, required = Object.keys(properties)) => Object.freeze({
  type: 'object', properties, required, additionalProperties: false,
});
const personalToolCatalog = Object.freeze([
  { name: 'query_agenda', description: '只读查询今天或明天的本机日程：忙段、委托提醒、冲突和推荐空档。不修改任何数据。',
    inputSchema: toolSchema({ day: { type: 'string', enum: ['today', 'tomorrow'], description: 'today 今天，tomorrow 明天' } }) },
  { name: 'query_commitments', description: '只读查询进行中的委托和待确认排程摘要。无参数，不修改任何数据。',
    inputSchema: toolSchema({}) },
  { name: 'search_memory', description: '在已授权的私人记忆中按关键词检索，仅返回私有条目，最多 5 条。未授权或未配置时如实说明。',
    inputSchema: toolSchema({ query: { type: 'string', minLength: 1, maxLength: 60, description: '简短检索词' } }) },
  { name: 'search_papers', description: '在本地文献库找回已收藏或近期论文，可按标题或编号筛选，最多 5 条。query 可留空。',
    inputSchema: toolSchema({ query: { type: 'string', maxLength: 80, description: '检索词，可留空列出最近收藏' } }) },
  { name: 'list_mail_headers', description: '只读列出已授权抽样的未读邮件头摘要（发件人、主题、时间）。遵循邮件授权；未授权时如实说明，不读取正文，不能发信。',
    inputSchema: toolSchema({}) },
  { name: 'search_pkm', description: '在主人显式登记的受控知识库目录中只读检索 Markdown/纯文本笔记，最多 5 条；默认关闭、空白名单不扫描目录，仅返回脱敏标题/相对路径/摘要，不返回物理路径或正文全文。',
    inputSchema: toolSchema({ query: { type: 'string', minLength: 1, maxLength: 80, description: '简短检索词' } }) },
  { name: 'propose_commitment', description: '生成一条委托变更的待确认提案（新建、改期、暂停或完成），不会直接写入。create 需提供 goal 和 when；reschedule 需提供 id 和 when；pause/complete 需提供 id。when 为未来本机时间，如“明天 10:00”或“2026-12-19 10:00”。',
    inputSchema: toolSchema({ action: { type: 'string', enum: ['create', 'reschedule', 'pause', 'complete'] },
      id: { type: 'string', pattern: '^c_[a-f0-9]{16}$' }, goal: { type: 'string', minLength: 1, maxLength: 100 },
      when: { type: 'string', minLength: 1, maxLength: 40 } }, ['action']) },
  { name: 'propose_memory_save', description: '生成一条保存私人记忆的待确认提案，不会直接写入。确认后才保存。',
    inputSchema: toolSchema({ text: { type: 'string', minLength: 1, maxLength: 200 },
      kind: { type: 'string', enum: ['fact', 'identity', 'preference', 'relationship', 'project', 'event', 'task'] },
      days: { type: 'integer', enum: [1, 7, 30, 90] }, sensitivity: { type: 'string', enum: ['private', 'local'] } }) },
  { name: 'propose_reading_save', description: '生成一条加入阅读清单的待确认提案（仅支持 GitHub 仓库主页或 arXiv 摘要页链接），不会直接写入。',
    inputSchema: toolSchema({ url: { type: 'string', minLength: 1, maxLength: 300,
      description: 'https://github.com/owner/repo 或 https://arxiv.org/abs/xxxx.xxxxx' } }) },
  { name: 'propose_calendar_event', description: '生成日历新建/改期/取消的待确认提案，不会直接写外部日历。create 需要 title/start/end，可选 note；reschedule 需要 uid/start/end，可选 title；cancel 仅需 uid。start/end 使用本机时间 YYYY-MM-DD HH:mm。',
    inputSchema: toolSchema({ action: { type: 'string', enum: ['create', 'reschedule', 'cancel'] },
      uid: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._@+-]{0,199}$', maxLength: 200 },
      title: { type: 'string', minLength: 1, maxLength: 100 }, note: { type: 'string', minLength: 1, maxLength: 200 },
      start: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2} \\d\\d:\\d\\d$', maxLength: 16 },
      end: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2} \\d\\d:\\d\\d$', maxLength: 16 } }, ['action']) },
  { name: 'propose_mail_draft', description: '生成一封待确认邮件提案，不会直接发送。仅单一规范收件人、主题和 1–1200 字纯文本；拒绝 HTML、附件路径、本地路径和邮件头注入，收件人必须命中发件白名单。',
    inputSchema: toolSchema({ to: { type: 'string', minLength: 1, maxLength: 160,
      pattern: '^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$' },
      subject: { type: 'string', minLength: 1, maxLength: 160 }, text: { type: 'string', minLength: 1, maxLength: 1200 } }) },
]);

// The task mailbox is published in the bridge heartbeat. Refuse anything
// stale, read-only, history-only or not explicitly writable by the owner.
function bridgeLinkState(root, now = Date.now()) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || /^[\\/]{2}/.test(root)) return null;
  try {
    const dir = path.join(root, 'state');
    const info = fs.lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    const lock = smallFile(dir, 'bridge.lock', 32);
    if (!/^[1-9]\d*$/.test(lock)) return null;
    const row = JSON.parse(smallFile(dir, 'runtime-health.json', 16384));
    if (row?.protocol !== 2 || String(row.pid) !== lock || !isPublicKey(row.workspacePublic) ||
        !Number.isSafeInteger(row.at) || row.at > now || now - row.at >= 30000 ||
        row.storage !== true || row.stateWritable !== true || row.workspaceTasks === false ||
        row.workspaceTaskHistory === true || row.delegations?.enabled !== true) return null;
    return { dir, key: row.workspacePublic };
  } catch { return null; }
}

function createPersonalLink(bridgeRoot) {
  const identity = createIdentity();
  let tail = Promise.resolve();
  function serialize(task) {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  }
  async function call(body, signal) {
    if (!validDesktopToolBody(body)) throw new Error('bad-request');
    return serialize(async () => {
      try {
        if (signal?.aborted) throw new Error('aborted');
        const access = bridgeLinkState(bridgeRoot);
        if (!access) throw new Error('unavailable');
        const at = Date.now(), nonce = randomBytes(16).toString('hex');
        const envelope = identity.seal(access.key, { at, nonce, body });
        const deadline = performance.now() + 6200;
        while (true) {
          if (signal?.aborted) throw new Error('aborted');
          try { postRequest(access.dir, envelope); break; }
          catch (error) {
            if (error?.code !== 'EEXIST') throw new Error('unavailable');
            if (performance.now() >= deadline) throw new Error('busy');
            await sleep(60);
          }
        }
        let last = '';
        while (true) {
          if (signal?.aborted) throw new Error('aborted');
          if (Date.now() - at >= maxAge - 500 || performance.now() >= deadline) throw new Error('timeout');
          let raw = '';
          try { raw = smallFile(access.dir, answerFile, 65536); }
          catch (error) { if (error?.code !== 'ENOENT') throw new Error('unavailable'); }
          if (raw && raw !== last) {
            last = raw;
            let reply = null;
            try {
              const outer = JSON.parse(raw);
              if (outer?.from === access.key) {
                const opened = identity.open(outer);
                if (opened?.nonce === nonce && Number.isSafeInteger(opened.at) && opened.at >= at &&
                    opened.at - at < maxAge && opened.at <= Date.now()) reply = opened.reply;
              }
            } catch { reply = null; }
            if (reply) return reply;
          }
          await sleep(100);
        }
      } catch (error) {
        if (error?.name === 'AbortError') throw new Error('aborted');
        throw error;
      }
    });
  }
  async function invoke(tool, fields, signal, proposal = null) {
    const body = proposal ? { op: 'desktopToolApply', tool, proposal, ...fields }
      : { op: 'desktopToolQuery', tool, ...fields };
    try {
      const reply = await call(body, signal);
      if (reply?.state === 'ready' && reply.tool === tool && reply.result &&
          typeof reply.result === 'object' && typeof reply.result.ok === 'boolean') return reply.result;
      return { ok: false, code: 'unavailable', message: '桌面工作空间暂时不可用，请稍后再试。' };
    } catch (error) {
      const code = error?.message === 'timeout' ? 'timeout' : error?.message === 'busy' ? 'busy' : 'unavailable';
      return { ok: false, code,
        message: code === 'timeout' ? '桌面工作空间响应超时，请稍后再试。'
          : code === 'busy' ? '桌面工作空间正忙，请稍后再试。' : '暂时无法访问桌面工作空间，请稍后再试。' };
    }
  }
  return { query: (tool, fields, signal) => invoke(tool, fields, signal), apply: (card, signal) => invoke(card.tool, card.action, signal, card.id) };
}

function personalRegistry(options, bridgeRoot, link) {
  const legacy = createWhaleTools(options);
  if (!link || !bridgeLinkState(bridgeRoot)) return legacy;
  const names = new Set(personalToolCatalog.map(tool => tool.name));
  return {
    list() { return [...legacy.list(), ...personalToolCatalog.map(tool => structuredClone(tool))]; },
    async run(request) {
      const { name, input, signal, current } = request;
      if (!names.has(name)) return legacy.run(request);
      try {
        if (signal?.aborted || (typeof current === 'function' && current() !== true)) return { ok: false, text: '本轮工具未授权或已取消。' };
        if (!validDesktopToolFields(name, input)) return { ok: false, text: '工具参数不正确，未执行。' };
        if (personalReadNames.has(name)) {
          const result = await link.query(name, input, signal);
          if (!result.ok) return { ok: false, text: result.message || '暂时无法完成查询。' };
          return { ok: true, text: JSON.stringify(result) };
        }
        const preview = await link.query(name, input, signal);
        if (!preview.ok) return { ok: false, text: preview.message || '无法生成待确认提案。' };
        if (typeof options.onProposal !== 'function') return { ok: false, text: '当前对话无法登记待确认提案，未执行任何写入。' };
        const card = options.onProposal({ tool: name, kind: preview.kind, title: preview.title,
          detail: preview.detail, action: preview.action });
        if (!card) return { ok: false, text: '当前对话无法登记待确认提案，未执行任何写入。' };
        return { ok: true, text: JSON.stringify({ proposal: { kind: card.kind, title: card.title, detail: card.detail },
          status: 'pending_confirmation', note: '待主人确认后才会写入；现在尚未保存。' }) };
      } catch { return { ok: false, text: '暂时无法访问桌面工作空间，请稍后再试。' }; }
    },
  };
}

// The old boolean covered web search only. Require the version of the
// one-turn consent that also discloses city lookup to Open-Meteo.
const networkConsent = 'public-v2';
function valid(body) {
  const { op, view, turn, text } = body;
  if (typeof op !== 'string' || !Object.hasOwn(keys, op) || !opaque(view)) return false;
  const expected = op === 'read' && body.archive === true ? 'archive,op,view' :
    op === 'send' ? (Object.hasOwn(body, 'attachment') ? 'attachment,' : '') + 'epoch,' +
      (Object.hasOwn(body, 'imageAttachment') ? 'imageAttachment,' : '') +
      (Object.hasOwn(body, 'model') ? 'model,' : '') + (Object.hasOwn(body, 'network') ? 'network,' : '') +
      'op,text,turn,view' : keys[op];
  if (op === 'send' && ((Object.hasOwn(body, 'model') &&
      !['auto', 'deepseek-flash', 'deepseek-pro'].includes(body.model)) ||
      (Object.hasOwn(body, 'network') && body.network !== networkConsent) ||
      ((Object.hasOwn(body, 'attachment') || Object.hasOwn(body, 'imageAttachment')) &&
        (body.network || body.model === 'deepseek-pro')) ||
      (Object.hasOwn(body, 'attachment') && Object.hasOwn(body, 'imageAttachment')))) return false;
  if (Object.keys(body).sort().join(',') !== expected ||
      (['send', 'stop', 'resume', 'decide'].includes(op) && !opaque(turn))) return false;
  if (op === 'decide' && (!opaque(body.id) || typeof body.accept !== 'boolean')) return false;
  return op !== 'send' || (typeof text === 'string' && text.length <= 8192 && !!text.trim() &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}]/u.test(text));
}

// Detection only. Never parse a value for storage from this normalized copy.
function paperRecallIntent(text) {
  if (typeof text !== 'string') return false;
  const query = text.normalize('NFKC').replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  return /^(?:请)?(?:帮我)?(?:找回|找|查|翻出|打开|查看)(?:一下)?(?:我)?(?:上次|最近|之前)(?:看过|看|读过|读|选过|选中|收藏)(?:的)?(?:那|这)?(?:一)?篇论文[。!?]*$/u.test(query);
}
function trackIntent(text) {
  if (typeof text !== 'string') return false;
  const compact = text.normalize('NFKC').replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const plain = compact.replace(/[\p{P}\p{S}]/gu, '');
  if (/授权项目跟进|撤销项目跟进|项目跟进授权|确认一次项目跟进|项目跟进申请|跟进授权码/u.test(plain)) return true;
  if (/^(?:请)?(?:帮我)?(?:(?:持续|每周|长期)跟进(?:一下)?(?:这个|一个|该)?项目:|(?:查看|查询|核对)项目进度)/u.test(compact)) return true;
  return /^(?:请)?(?:帮我)?(?:(?:持续|每周|长期)跟进(?:一下)?(?:这个|一个|该)?项目|(?:开启|新建|开始|申请)项目跟进)$/u.test(plain);
}

function memoryEntryInput(text) {
  if (typeof text !== 'string') return false;
  const normalized = text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const memoryLead = /^(?:请)?(?:帮我记住\s*[:：，,]?|记住\s*(?:[:：，,]|(?=我(?:平时|通常|一般|一直|以后|今后)?(?:更|最|很|比较|不太|不再|不)?(?:喜欢|偏好|偏爱|习惯|希望|爱吃|爱喝|讨厌|吃不惯|不吃|不喝|对[^，。！？,!?\n]{1,24}过敏))))/u;
  // Match handoffs and pasted lines too. Only the original, unmodified input can become a draft.
  const lines = '\n' + normalized.replace(/\s+/gu, run => /[\r\n\u2028\u2029]/u.test(run) ? '\n' : '');
  for (const boundary of lines.matchAll(/[\n>"'“‘「『:]|接续对话|转发|引用/gu)) {
    const start = boundary.index + boundary[0].length;
    // Bound each lookahead even in a long paste with many line breaks.
    if (memoryLead.test(lines.slice(start, start + 160).replaceAll('\n', ''))) return true;
  }
  return false;
}

// This endpoint has no private bridge capability. Do not forward a misplaced
// pairing/approval code or obvious credential pasted into the ordinary composer.
function sensitive(text, archive = false) {
  if (paperRecallIntent(text) || trackIntent(text) || memoryEntryInput(text)) return true;
  const plain = text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
  const compact = plain.replace(/\s/gu, '');
  const command = compact.replace(/[\p{P}\p{S}\p{Cf}]/gu, '');
  if (/继续QQ的记忆问题|用私人记忆回答|请在主人私聊重新核对私人记忆回答|(?:按|根据)我的偏好|(?:用|按)我的私人记忆/iu.test(command)) return true;
  if (/任务概况·\d\d:\d\d|未结束委托\d+项,其中排程中的一次性提醒\d+项/u.test(compact)) return true;
  if (/当前回答偏好|(?:查看|查询|查一下|看看|看一下)(?:我(?:现在|当前)?的|(?:现在|当前)的?)?(?:回答|回复)(?:偏好|风格)|(?:回答|回复)(?:偏好|风格)(?:是什么|是怎样的)|^(?:请问|请)?(?:我(?:现在|当前)?的|(?:现在|当前)的?)?(?:回答|回复)(?:偏好|风格)呢?$/u.test(command)) return true;
  if (/(?:确认|取消)偏好|核对回答偏好|已保存回答偏好|已恢复默认回答风格|恢复默认回答风格|记住.{0,30}(?:回答|回复|简短|简洁|结论|分步)|(?:以后|今后)请?的?(?:回答|回复)时?请?都?(?:先(?:说|给出?)结论|分步(?:说明|回答|回复)|[再更]?(?:简短|简洁))/u.test(command)) return true;
  if (/(?:确认|放弃)更改[0-9a-f]{12}/iu.test(command)) return true;
  if (/(?:授权|撤销)双端对话|双端对话授权|已开启双端对话|已结束双端对话|请在主人私聊重新核对双端对话/u.test(command)) return true;
  const token = /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{6,}|bearer\s+[\w./+=-]+/iu;
  if (/今日邮件(?:速览|重点)|回复地址与发件人不同|仅按邮件头筛选|邮件头,没|查邮件(?:[a-z][a-z0-9_-]{0,23}|账户别名)今日重点|今天哪些邮件需要我处理|今天(?:的|有(?:哪些|什么))?重要邮件(?:有哪些|有什么)?(?:呢)?(?=$|[\p{P}\p{S}])/iu.test(compact) ||
      /授权邮件|撤销邮件|[md]_[0-9a-f]{12}|本地草稿|草拟回复|回复草稿|本机邮件授权|收件箱未读抽样|QQ邮箱只读抽样|邮件标题来自外部/iu.test(compact) ||
      /^[\p{P}\p{S}]*(?:我的草稿|查看草稿|删除草稿|我的邮箱|查邮件|查看邮件|未读邮件|今天哪些邮件需要我处理)/u.test(compact)) return true;
  if (archive && (
    /<\|(?:im_start|im_end|start_header_id|end_header_id|system|developer|assistant|tool)\|>|<\/?(?:system|developer|assistant|tool)(?:>|\s)|^[ \t]*(?:system|developer|tool)[ \t]*:/imu.test(plain) ||
    /(?:授权|撤销)(?:对话|陪伴|打扰预算|静默|主动通知|应用台|邮件|记忆|偏好|任务台|阅读清单|单次审批)|确认委托|拒绝委托/u.test(command) ||
    /来自QQ|查看接续|接续对话|桌面接续|撤回共享|清空对话|共享论文列表到对话|撤回论文共享|(?:暂停|恢复)(?:私聊陪伴|主动通知|主动搭话|自动追问)/u.test(command)
  )) return true;
  return /^(?:授权|撤销)(?:陪伴|对话(?:接回)?|邮件|记忆|静默|偏好|任务台|单次审批|应用台|打扰预算|主动通知|阅读清单)$/u.test(command) ||
    /^(?:查看接续|撤回共享|清空对话|(?:暂停|恢复)(?:私聊陪伴|主动通知|主动搭话|自动追问))$/u.test(command) ||
    /^(?:接续对话|桌面接续|来自QQ)/iu.test(compact) ||
    /^(?:共享论文列表到对话|撤回论文共享)$/u.test(command) ||
    /(?:论文接续·|论文列表共享·|请在主人私聊重新核对论文接续|(?:项目论文|最近同步的论文)·\d{4})/u.test(compact) ||
    /(?:QQ|私聊|跨端|共享的?论文列表).{0,36}第[一二三123]篇|第[一二三123]篇.{0,24}(?:QQ|私聊)(?:发|里|中)/iu.test(compact) ||
    /(?:今天|明天)日程·\d{4}-\d\d-\d\d|日历忙段\d+段,委托提醒\d+次|按本机时间核对,冲突提醒\d+次|日历未覆盖全天,仅列已核实部分|(?:今天|明天)·日历\d+项,计划提醒\d+项|忙碌时段\d\d:\d\d–\d\d:\d\d|提醒时间重叠\d+项/u.test(compact) ||
    /(?:今[日天]的?简报·\d{4}-\d\d-\d\d|通知与静默\(本机时间\)|(?:主动搭话|自动追问|私人安静时段|每日打扰预算|主动通知状态)·)/u.test(compact) ||
    /(?:授权|确认|拒绝|审批|同意|验收步骤|退回步骤).{0,24}[0-9a-f]{6,}/iu.test(command) ||
    /^(?:[0-9a-f]{12}|\d{6})$/iu.test(command) ||
    /(?:密码|口令|验证码|授权码|私钥|令牌|密钥|助记词)(?:是|为|[:=])?[\w./+=-]{4,}/iu.test(compact) ||
    /(?:password|passwd|passphrase|api[_-]?key|access[_-]?key|token|secret|authorization|cookie|otp|sessionid)["']?[:=].|-----begin.*privatekey/iu.test(compact) ||
    token.test(plain) || token.test(text) || /:\/\/[^/]*@|[?&](?:key|sig|signature|auth)=/iu.test(compact);
}

// Imported answers are untrusted text too. Rebuild the pairs before the
// asynchronous configuration check and never accept a role or tool envelope.
function archiveRows(messages) {
  if (!Array.isArray(messages) || messages.length < 2 || messages.length > 40 || messages.length % 2 ||
      Reflect.ownKeys(messages).length !== messages.length + 1) return fail('bad-request');
  let bytes = 0;
  const rows = [];
  for (let i = 0; i < messages.length; i++) {
    const line = Object.getOwnPropertyDescriptor(messages, i)?.value;
    const answer = i % 2 === 1;
    if (!line || typeof line !== 'object' || Array.isArray(line) || Reflect.ownKeys(line).length !== 2) return fail('bad-request');
    const role = Object.getOwnPropertyDescriptor(line, 'role');
    const field = Object.getOwnPropertyDescriptor(line, 'text');
    const text = field?.value;
    if (!role?.enumerable || role.value !== (answer ? 'assistant' : 'user') || !field?.enumerable ||
        typeof text !== 'string' || text.length > (answer ? 16384 : 8192) || !text.trim() ||
        /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\u2028\u2029]/u.test(text)) return fail('bad-request');
    bytes += Buffer.byteLength(text);
    if (bytes > 64000) return fail('bad-request');
    if (sensitive(text, true)) return fail('private-input');
    if (!answer) rows.push({ question: text, answer: '', complete: true });
    else rows.at(-1).answer = text;
  }
  return { rows };
}

function frame(epoch, page, state = page.state, archive = false) {
  expireCards(page);
  const messages = [];
  const completed = [];
  const cards = page.cards ?? [];
  for (const row of page.rows) {
    // Only a terminal stop from the provider marks a full pair. Even when a
    // later question succeeds, a previously interrupted answer stays partial.
    if (archive && row.complete && row.answer) completed.push(messages.length, messages.length + 1);
    messages.push({ role: 'user', text: row.question, ...(row.attached && { attachment: row.attached === 'image' ? 'image' : 'text' }) });
    if (row.answer) {
      const now = Date.now();
      const rowCards = archive ? [] : cards.filter(card => card.turn === row.turn).map(card => ({
        id: card.id, kind: card.kind, title: card.title, detail: card.detail, status: card.status,
        expires: card.expires, expiresInMs: Math.max(0, Math.min(300000, card.expires - now)), turn: card.turn,
        ...(card.status === 'failed' ? { code: safeDialogCode(card.code),
          reason: safeDialogReason(card.reason, '操作未能完成，请稍后重试。') } : {}),
      }));
      messages.push({ role: 'assistant', text: row.answer, ...(rowCards.length && { cards: rowCards }) });
    }
  }
  const tools = page.rows.at(-1)?.tools;
  return { ok: true, value: { state, messages, turn: page.active?.turn || '', epoch, ...(archive && { completed }),
    ...(!archive && tools?.length ? { tools: tools.map(({ name, state, source }) => ({ name, state, ...(source && { source }) })) } : {}),
    ...(!archive && state === 'error' && page.error && dialogCodes.has(page.error.code) ? {
      error: { code: page.error.code, text: safeDialogReason(page.error.text, dialogDefaultText[page.error.code]),
        accepted: page.error.accepted === true },
    } : {}) } };
}

// Reads do not allocate pages. When a new send or restore needs a slot,
// only a cleared/empty page may be retired, never even an idle conversation.
function makeRoom(pages) {
  if (pages.size < 16) return true;
  for (const [view, page] of pages) {
    if (!page.active && !page.rows.length) return pages.delete(view);
  }
  return false;
}

function dropPendingCards(page) {
  for (const card of page?.proposals?.values?.() ?? []) if (card.status === 'pending') card.status = 'expired';
  page?.proposals?.clear?.();
}
function expireCards(page, now = Date.now()) {
  if (!page?.proposals) return;
  for (const [id, card] of page.proposals) {
    if (card.status !== 'pending' || now >= card.expires) {
      if (card.status === 'pending') card.status = 'expired';
      page.proposals.delete(id);
    }
  }
}

function endTools(row) {
  for (const item of row?.tools || []) if (item.state === 'running') item.state = 'error';
}

function stop(page) {
  const active = page.active;
  page.active = null;
  dropPendingCards(page);
  if (active) {
    endTools(page.rows.at(-1));
    endTools(page.trace);
    page.state = 'stopped';
    delete page.error;
    active.abort.abort();
  }
}

// DSH can share a Peer between windows. The second key is an unpredictable
// per-window capability. No history enters the development session store.

// Same canonical envelope as the portable client archive. Only the owner
// client has the password. Authentication and decryption happen on preview.
function sealedCopy(value) {
  if (typeof value !== 'string' || value.length > 256 * 1024) return false;
  try {
    const { salt, iv, ciphertext } = JSON.parse(value);
    const bytes = field => {
      if (typeof field !== 'string') return -1;
      const buffer = Buffer.from(field, 'base64');
      return buffer.toString('base64') === field ? buffer.length : -1;
    };
    return bytes(salt) === 16 && bytes(iv) === 12 && bytes(ciphertext) > 16 &&
      value === JSON.stringify({ format: 'whale-desktop', version: 1, kdf: 'PBKDF2-SHA256',
        iterations: 600000, cipher: 'AES-256-GCM', salt, iv, ciphertext });
  } catch { return false; }
}

function desktopCopies(root, body) {
  const { op, id, serialized } = body;
  const ok = value => ({ ok: true, value });
  if (op === 'saveCopy' && !sealedCopy(serialized)) return fail('bad-request');
  if ((op === 'loadCopy' || op === 'deleteCopy') && !opaque(id)) return fail('bad-request');
  if (typeof root !== 'string' || !path.isAbsolute(root) || /^[\\/]{2}/.test(root)) return fail('copy-unavailable');
  try {
    const base = path.resolve(root);
    const state = path.join(base, 'state');
    const dir = path.join(state, 'desktop-copies');
    for (const entry of [base, state, dir]) {
      let info = fs.lstatSync(entry, { throwIfNoEntry: false });
      if (!info && entry === dir) {
        if (op !== 'saveCopy') return op === 'copies' ? ok({ copies: [] }) : fail('stale');
        fs.mkdirSync(dir, { mode: 0o700 });
        info = fs.lstatSync(dir);
      }
      if (!info?.isDirectory() || info.isSymbolicLink() || fs.realpathSync.native(entry) !== entry) {
        return fail('copy-unavailable');
      }
    }
    const file = key => path.join(dir, key + '.sealed');
    function metadata(key) {
      const stat = fs.lstatSync(file(key), { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) throw Error();
      return { id: key, savedAt: Math.floor(stat.mtimeMs) };
    }
    if (op === 'loadCopy' || op === 'deleteCopy') {
      if (!metadata(id)) return fail('stale');
      if (op === 'deleteCopy') {
        fs.unlinkSync(file(id));
        return ok({ deleted: true });
      }
      const data = fs.readFileSync(file(id), 'utf8');
      return sealedCopy(data) ? ok({ serialized: data }) : fail('copy-unavailable');
    }
    const keys = fs.readdirSync(dir).filter(name => /^[a-f0-9]{32}\.sealed$/.test(name))
      .map(name => name.slice(0, 32));
    if (op === 'copies') {
      const copies = keys.map(metadata).filter(Boolean).sort((a, b) => b.savedAt - a.savedAt);
      return ok({ copies });
    }
    if (op !== 'saveCopy') return fail('bad-request');
    if (keys.length >= 12) return fail('copy-limit');
    const key = randomBytes(16).toString('hex');
    const tmp = path.join(dir, key + '.tmp');
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file(key));
      return ok(metadata(key));
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* moved or inaccessible */ }
    }
  } catch { return fail('copy-unavailable'); }
}

export function createDesktopDialog(ctx, bridgeRoot) {
  const link = createPersonalLink(bridgeRoot);
  const model = createDesktopModel(ctx, options => personalRegistry(options, bridgeRoot, link));
  const peers = new Map();
  let disposed = false;

  function registerProposal(page, turn, epoch, proposal, live) {
    if (!live() || !proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return null;
    const { tool, kind, title, detail, action } = proposal;
    if (!personalProposalNames.has(tool) || !['commitment', 'memory', 'reading', 'calendar', 'mail'].includes(kind) ||
        !cardText(title, 60) || !cardText(detail, 240) ||
        !action || typeof action !== 'object' || Array.isArray(action) || !validDesktopToolFields(tool, action)) return null;
    const now = Date.now();
    const card = { id: randomBytes(16).toString('hex'), kind, title, detail, status: 'pending',
      createdAt: now, expires: now + proposalCardLimit, turn, epoch, tool, action: structuredClone(action) };
    page.proposals ??= new Map();
    page.cards ??= [];
    page.proposals.set(card.id, card);
    page.cards.push(card);
    if (page.cards.length > 24) page.cards.splice(0, page.cards.length - 24);
    return card;
  }

  async function decide(page, entry, body, signal) {
    const now = Date.now();
    expireCards(page, now);
    const card = page.proposals?.get(body.id);
    const latest = page.rows.at(-1);
    if (!card || card.status !== 'pending' || card.turn !== body.turn || card.epoch !== entry.epoch ||
        latest?.turn !== body.turn || now >= card.expires || page.active) {
      if (card && card.status === 'pending' && (now >= card.expires || latest?.turn !== card.turn)) {
        card.status = 'expired';
        page.proposals.delete(card.id);
      }
      return fail(page.active && card ? 'busy' : 'stale');
    }
    if (!body.accept) {
      card.status = 'cancelled';
      page.proposals.delete(card.id);
      return frame(entry.epoch, page);
    }
    // One-time: consume before any asynchronous bridge work. A timeout or lost
    // reply degrades to "failed" and can never replay the same confirmation.
    card.status = 'applying';
    page.proposals.delete(card.id);
    let result = null;
    try { result = await link.apply(card, signal); } catch { result = null; }
    if (result?.ok === true) {
      card.status = 'done';
      delete card.code;
      delete card.reason;
      if (typeof result.detail === 'string' && cardText(result.detail, 200)) card.detail = result.detail;
    } else {
      card.status = 'failed';
      card.code = safeDialogCode(result?.code);
      card.reason = safeDialogReason(result?.reason ?? result?.message,
        card.code === 'timeout' ? '确认请求响应超时，请核对后重试。'
          : card.code === 'busy' ? '工作空间正忙，请稍后重试。' : '确认未能完成，请核对当前状态后重试。');
    }
    card.decidedAt = Date.now();
    return frame(entry.epoch, page);
  }
  function forget(connection) {
    const entry = peers.get(connection);
    if (!entry) return;
    peers.delete(connection);
    connection.removeEventListener('abort', entry.release);
    for (const page of entry.pages.values()) {
      stop(page);
      page.rows.length = 0;
      delete page.trace;
    }
    entry.pages.clear();
    entry.seen.clear();
    entry.visited.clear();
    entry.restoring.clear();
  }
  function dispose() {
    disposed = true;
    for (const connection of peers.keys()) forget(connection);
  }

  async function run(page, active, current, text, attachment, choice, network, epoch, imageAttachment) {
    let receipt;
    const history = [];
    for (const row of page.rows) {
      if (row.complete) history.push({ role: 'user', text: row.question }, { role: 'assistant', text: row.answer });
    }
    const row = { question: text, answer: '', complete: false,
      attached: imageAttachment !== undefined ? 'image' : attachment !== undefined ? 'text' : '', turn: active.turn };
    page.rows.push(row);
    delete page.error;
    if (page.rows.length > 20) page.rows.shift();
    try {
      const result = await model.ask({ text, history, attachment, imageAttachment, model: choice, network, signal: active.abort.signal, current,
        onProposal(proposal) {
          if (!current()) return null;
          return registerProposal(page, active.turn, epoch, proposal, current);
        },
        onClock(value) {
          if (current()) receipt = value;
        },
        onStep(path, model) {
          if (!current()) throw Error();
          page.trace.path = path;
          page.trace.model = model;
        },
        onResponse() {
          if (!current()) throw Error();
          page.trace.calls++;
          for (const item of page.trace.tools) if (item.state !== 'running') item.returned = true;
        },
        onTool(name, state, source) {
          if (!current()) throw Error();
          const events = page.trace.tools;
          if (state === 'running') events.push({ name, state, returned: false });
          else events.at(-1).state = state;
          row.tools ??= [];
          if (state === 'running') {
            row.answer = '';
            row.tools.push({ name, state, ...(name === 'read' && Number.isInteger(source) && source >= 1 && source <= 5 && { source }) });
          } else row.tools.at(-1).state = state;
        },
        onText(value) {
          if (!current()) throw Error();
          row.answer = value;
        }
      });
      if (!current()) return;
      if (result && result.ok === false) {
        // 视觉能力不满足等明确拒绝：以一条不可信到后续上下文的普通回复呈现提示，不计入完整问答历史。
        row.answer = typeof result.message === 'string' && cardText(result.message, 200) ? result.message : '当前无法完成对话，请稍后再试。';
        row.complete = false;
        page.state = result.code === 'vision-unsupported' ? 'ready' : 'error';
        if (page.state === 'error' && dialogCodes.has(result.code)) {
          page.error = { code: result.code,
            text: safeDialogReason(result.dialogText ?? result.message, dialogDefaultText[result.code]),
            accepted: result.accepted === true };
        } else delete page.error;
        return;
      }
      row.answer = result.text;
      delete page.error;
      if (!result.truncated && receipt && page.trace.tools.some(tool =>
        tool.name === 'clock' && tool.returned && tool.state === 'done')) {
        page.trace.clockMatch = clockMatch(receipt, row.answer);
      }
      // The answer can quote the file. Exclude this entire pair from later
      // model inputs and from the indices used to build portable archives.
      row.complete = !row.attached && !result.truncated && !memoryEntryInput(result.text) && !paperRecallIntent(result.text) && !trackIntent(result.text);
      page.state = result.truncated ? 'stopped' : 'ready';
    } catch (error) {
      if (!current()) return;
      endTools(row);
      endTools(page.trace);
      dropPendingCards(page);
      row.answer = '';
      if (error && dialogCodes.has(error.code)) {
        page.error = { code: error.code,
          text: safeDialogReason(error.dialogText, dialogDefaultText[error.code]),
          accepted: error.accepted === true };
      } else delete page.error;
      page.state = 'error';
    } finally {
      if (page.active === active) page.active = null;
    }
  }

  async function request(body, signal, peer) {
    const connection = peer.signal;
    const owner = () => !disposed && peer.principal?.kind === 'owner' && peer.signal === connection && !connection.aborted;
    if (!(connection instanceof AbortSignal) || !(signal instanceof AbortSignal) || !owner() || signal.aborted) {
      return fail('forbidden');
    }
    const { op, view, turn, text } = body;
    let entry = peers.get(connection);
    // An open panel can outlive its login. Require the current Peer as well
    // as the marker from its read before accepting text or affecting a turn.
    const copyOp = ['copies', 'saveCopy', 'loadCopy', 'deleteCopy'].includes(op);
    if ((copyOp || ['send', 'clear', 'stop', 'resume', 'decide'].includes(op)) &&
        (!Object.hasOwn(body, 'epoch') || !opaque(body.epoch) || entry?.epoch !== body.epoch)) {
      return fail('session-changed');
    }
    if (!valid(body)) return fail('bad-request');
    if (op === 'diagnostics') {
      // Never allocate or revive a conversation, probe credentials, or
      // serialize rows/archives for this owner-only snapshot.
      const page = entry?.pages.get(view), trace = page?.trace;
      if (!trace) return { ok: true, value: { state: 'empty' } };
      const state = page.active ? 'busy' : page.state;
      return { ok: true, value: { state, ...structuredClone(trace) } };
    }
    if (copyOp) {
      if (!entry.visited.has(view)) return fail('session-changed');
      return desktopCopies(bridgeRoot, body);
    }
    const choice = Object.hasOwn(body, 'model') ? body.model : undefined;
    const network = Object.hasOwn(body, 'network') && body.network === networkConsent;
    let attachment, imageAttachment;
    if (op === 'send' && Object.hasOwn(body, 'attachment')) {
      attachment = desktopAttachment(Object.getOwnPropertyDescriptor(body, 'attachment')?.value);
      if (attachment === null) return fail('bad-request');
      if (sensitive(attachment, true) || attachment.split('\n').some(line => line.trim() && sensitive(line, true))) {
        return fail('private-input');
      }
    }
    if (op === 'send' && Object.hasOwn(body, 'imageAttachment')) {
      imageAttachment = desktopImageAttachment(Object.getOwnPropertyDescriptor(body, 'imageAttachment')?.value);
      if (imageAttachment === null) return fail('bad-request');
    }
    if (op === 'send' && sensitive(text, attachment !== undefined || imageAttachment !== undefined)) return fail('private-input');
    if (!entry) {
      // An opaque continuity marker for in-memory drafts, never a grant.
      entry = { pages: new Map(), seen: new Set(), visited: new Set(), restoring: new Map(),
        epoch: randomBytes(16).toString('hex'), release: () => forget(connection) };
      connection.addEventListener('abort', entry.release, { once: true });
      peers.set(connection, entry);
    }
    const { pages, seen, visited, restoring } = entry;
    const snapshot = (page, state) => frame(entry.epoch, page, state, op === 'read' && body.archive === true);
    if (op === 'resume') {
      // Never write into a view even if it was only read, cleared or evicted.
      // Keep this bounded without forgetting old capabilities within an epoch.
      if (visited.has(view) || pages.has(view) || seen.has(turn)) return fail('stale');
      if (visited.size >= 8192 || seen.size >= 4096 || restoring.size >= 16) return fail('busy');
      const imported = archiveRows(body.messages);
      if (!imported.rows) return imported;
      visited.add(view);
      seen.add(turn);
      restoring.set(view, turn);
      try {
        const configured = await model.configured();
        if (!owner() || signal.aborted || peers.get(connection) !== entry) return fail('forbidden');
        if (restoring.get(view) !== turn || pages.has(view)) return fail('stale');
        if (!makeRoom(pages)) return fail('busy');
        const restored = { state: 'ready', rows: imported.rows, active: null, proposals: new Map(), cards: [] };
        pages.set(view, restored);
        return snapshot(restored, configured ? 'ready' : 'offline');
      } finally {
        restoring.delete(view);
      }
    }
    if (visited.size < 8192) visited.add(view);
    if (restoring.has(view)) {
      if (op !== 'clear' && !(op === 'stop' && turn === restoring.get(view))) return fail('busy');
      restoring.delete(view);
      return snapshot({ rows: [], state: 'ready', proposals: new Map(), cards: [] });
    }
    if (op === 'decide') {
      const page = pages.get(view);
      if (!page || !entry?.pages.get(view) || !page.proposals) return fail('stale');
      return decide(page, entry, body, signal);
    }
    let page = pages.get(view);
    if (!page && op !== 'send') {
      // Merely opening/reloading a panel must never consume a session slot.
      const configured = op !== 'read' || await model.configured();
      if (!owner() || signal.aborted || peers.get(connection) !== entry) return fail('forbidden');
      const latest = pages.get(view);
      return latest ? snapshot(latest) : snapshot({ rows: [], state: configured ? 'ready' : 'offline' });
    }
    if (!page) {
      if (seen.has(turn)) return fail('stale');
      if (seen.size >= 4096 || !makeRoom(pages)) return fail('busy');
      page = { state: 'ready', rows: [], active: null, proposals: new Map(), cards: [] };
    }
    pages.delete(view);
    pages.set(view, page);
    const live = () => owner() && pages.get(view) === page;
    if (op === 'clear') {
      stop(page);
      page.state = 'ready';
      page.rows.length = 0;
      page.cards = [];
      delete page.trace;
      delete page.error;
      return snapshot(page);
    }
    if (op === 'stop') {
      if (page.active?.turn === turn) stop(page);
      return snapshot(page);
    }
    if (op === 'read') {
      if (page.state !== 'ready') return snapshot(page);
      const configured = await model.configured();
      if (!live() || signal.aborted) return fail('forbidden');
      return snapshot(page, page.state === 'ready' && !configured ? 'offline' : page.state);
    }

    // Reserve synchronously, before configuration checks can yield. A retry
    // with the same turn can never start another billable call, even after clear.
    if (seen.has(turn)) return snapshot(page);
    if (page.active || seen.size >= 4096) return fail('busy');
    dropPendingCards(page);
    seen.add(turn);
    const active = { turn, abort: new AbortController() };
    page.active = active;
    page.state = 'streaming';
    delete page.error;
    page.trace = { at: Date.now(), path: 'pending', model: 'unknown', calls: 0, tools: [] };
    const current = () => live() && page.active === active && !active.abort.signal.aborted;
    const configured = await model.configured(choice);
    if (!live() || signal.aborted) {
      if (page.active === active) stop(page);
      return fail('forbidden');
    }
    if (!current()) return snapshot(page);
    if (!configured) {
      page.active = null;
      delete page.trace;
      delete page.error;
      page.state = 'ready';
      return snapshot(page, 'offline');
    }
    // The HTTP call ends now. The model stream belongs to the authenticated
    // Peer and its turn, not to any one of the short-lived read requests.
    void run(page, active, current, text, attachment, choice, network, entry.epoch, imageAttachment);
    return snapshot(page);
  }
  return { request, forget, dispose };
}
