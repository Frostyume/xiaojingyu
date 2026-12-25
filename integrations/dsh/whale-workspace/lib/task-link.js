// One bounded local mailbox per bridge. No console credential, TCP listener,
// DSH session or QQ message is required to exchange an encrypted task view.
import { createECDH, randomBytes, hkdfSync, createCipheriv, createDecipheriv } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const requestFile = 'whale-tasks-request.json';
export const answerFile = 'whale-tasks-reply.json';
export const maxAge = 8000;
export const isPublicKey = value => typeof value === 'string' && /^0[23][a-f0-9]{64}$/.test(value);

// Desktop 「与我对话」 personal-agent tool bus. Read tools never mutate state;
// proposal tools only describe a pending change until the owner confirms it.
export const desktopReadTools = Object.freeze([
  'query_agenda', 'query_commitments', 'search_memory', 'search_papers', 'list_mail_headers', 'search_pkm',
]);
export const desktopProposalTools = Object.freeze([
  'propose_commitment', 'propose_memory_save', 'propose_reading_save', 'propose_calendar_event', 'propose_mail_draft',
]);
const toolReadSet = new Set(desktopReadTools);
const toolProposalSet = new Set(desktopProposalTools);
const toolText = (value, min, max) => typeof value === 'string' && value.length >= min && value.length <= max &&
  value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(value);
const toolWhen = value => typeof value === 'string' &&
  /^(?:(?:今天|明天|后天|下周[一二三四五六日天]|\d{4}-\d{2}-\d{2})\s*(?:上午|下午|晚上)?(?:[01]?\d|2[0-3])[:：][0-5]\d|[1-9]\d{0,3}(?:分钟|小时|天)后)$/.test(value);
const toolId = value => typeof value === 'string' && /^c_[a-f0-9]{16}$/.test(value);
const toolUid = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,199}$/.test(value);
const toolCalendarDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d\d:\d\d$/.test(value)) return NaN;
  const [date, clock] = value.split(' ');
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = clock.split(':').map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12 ||
      day < 1 || day > days || hour < 0 || hour > 23 || minute < 0 || minute > 59) return NaN;
  return Date.UTC(year, month - 1, day, hour, minute);
};
const toolDateTime = value => Number.isFinite(toolCalendarDate(value));
const toolCalendarRange = fields => {
  if (fields.action === 'cancel') return true;
  const start = toolCalendarDate(fields.start), end = toolCalendarDate(fields.end);
  return Number.isFinite(start) && Number.isFinite(end) && end > start && end - start <= 24 * 60 * 60 * 1000;
};
const toolEmail = value => typeof value === 'string' && value.length <= 160 && value === value.trim() &&
  /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value);
const toolPlainText = value => typeof value === 'string' && value.length >= 1 && value.length <= 1200 &&
  !/\r/u.test(value) &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(value) &&
  !/<(?:\/?[a-z][a-z0-9-]*(?:\s|\/?>)|!doctype|\?xml)/iu.test(value) &&
  !/(?:file:|attachment|local(?:path)?|cid:|content-disposition|(?:[A-Za-z]:\\|\\\\)|\/(?:Users|home|var|tmp|private|root|appdata)\b|^[ \t]*(?:bcc|cc|from|reply-to|subject|content-type|mime-version|x-[a-z0-9-]+)[ \t]*:)/imu.test(value);
const toolReadingUrl = /^(?:https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}|https:\/\/arxiv\.org\/abs\/\d{4}\.\d{4,5}(?:v[1-9]\d*)?)$/;

// Validate the per-tool payload without the wire wrapper. Both the plugin and
// the bridge call this so a confirmation re-checks exactly what it will write.
export function validDesktopToolFields(tool, fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.hasOwn(fields, 'action') && tool === 'propose_commitment') return false;
  const keys = Object.keys(fields).sort().join(',');
  if (tool === 'query_agenda') return keys === 'day' && (fields.day === 'today' || fields.day === 'tomorrow');
  if (tool === 'query_commitments' || tool === 'list_mail_headers') return keys === '';
  if (tool === 'search_memory') return keys === 'query' && toolText(fields.query, 1, 60);
  if (tool === 'search_papers') return keys === 'query' && (fields.query === '' || toolText(fields.query, 1, 80));
  if (tool === 'propose_commitment') {
    if (fields.action === 'create') return keys === 'action,goal,when' &&
      toolText(fields.goal, 1, 100) && !/\[CQ:/iu.test(fields.goal) && toolWhen(fields.when);
    if (fields.action === 'reschedule') return keys === 'action,id,when' && toolId(fields.id) && toolWhen(fields.when);
    if (fields.action === 'pause' || fields.action === 'complete') return keys === 'action,id' && toolId(fields.id);
    return false;
  }
  if (tool === 'propose_memory_save') return keys === 'days,kind,sensitivity,text' &&
    toolText(fields.text, 1, 200) &&
    ['fact', 'identity', 'preference', 'relationship', 'project', 'event', 'task'].includes(fields.kind) &&
    [1, 7, 30, 90].includes(fields.days) && (fields.sensitivity === 'private' || fields.sensitivity === 'local');
  if (tool === 'search_pkm') return keys === 'query' && toolText(fields.query, 1, 80);
  if (tool === 'propose_calendar_event') {
    if (!['create', 'reschedule', 'cancel'].includes(fields.action) || !toolCalendarRange(fields)) return false;
    if (fields.action === 'create') return (keys === 'action,end,start,title' || keys === 'action,end,note,start,title') &&
      toolText(fields.title, 1, 100) && (!Object.hasOwn(fields, 'note') || toolText(fields.note, 1, 200));
    if (fields.action === 'reschedule') return (keys === 'action,end,start,uid' || keys === 'action,end,start,title,uid') &&
      toolUid(fields.uid) && (!Object.hasOwn(fields, 'title') || toolText(fields.title, 1, 100));
    return keys === 'action,uid' && toolUid(fields.uid);
  }
  if (tool === 'propose_mail_draft') return keys === 'subject,text,to' && toolEmail(fields.to) &&
    toolText(fields.subject, 1, 160) && toolPlainText(fields.text);
  if (tool === 'propose_reading_save') return keys === 'url' && typeof fields.url === 'string' && toolReadingUrl.test(fields.url);
  return false;
}

export function validDesktopToolBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const { op, tool } = body;
  const apply = op === 'desktopToolApply';
  if (op !== 'desktopToolQuery' && !apply) return false;
  if (typeof tool !== 'string' || (apply ? !toolProposalSet.has(tool) : !toolReadSet.has(tool) && !toolProposalSet.has(tool))) return false;
  const wrapper = apply ? ['op', 'proposal', 'tool'] : ['op', 'tool'];
  if (apply && (typeof body.proposal !== 'string' || !/^[a-f0-9]{32}$/.test(body.proposal))) return false;
  const fields = {};
  for (const key of Object.keys(body)) if (!wrapper.includes(key)) fields[key] = body[key];
  if (Object.keys(body).length !== wrapper.length + Object.keys(fields).length) return false;
  if (!apply && toolProposalSet.has(tool) && Object.hasOwn(fields, 'proposal')) return false;
  return validDesktopToolFields(tool, fields);
}

// Both ends require a direct planning question before releasing scoped counts.
export function pairedTaskQuestion(text) {
  return typeof text === 'string' && text.length <= 80 &&
    /^(?:请)?(?:根据|结合)(?:我)?(?:当前|目前|现在|今天)?的?(?:任务|委托)(?:和提醒)?(?:数量|概况|统计)[，, ]?(?:请)?(?:帮我安排(?:一下)?(?:今天|今日)?的?(?:工作节奏|工作|时间)|给我(?:一些|点)?(?:安排|规划|时间安排|工作安排)建议|我(?:今天)?该怎么安排(?:时间|工作)?)[？?。！!]?$/u.test(text);
}

export function validQuotaLimit(value) {
  return value === null || (Number.isInteger(value) && value >= 0 && value <= 99);
}

export function validQuietRule(rule) {
  if (rule === null) return true;
  const clock = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  return !!rule && typeof rule === 'object' && !Array.isArray(rule) &&
    Object.keys(rule).sort().join(',') === 'end,start' && clock(rule.start) && clock(rule.end);
}

function validTrackText(text, limit) {
  if (typeof text !== 'string' || !text || text.length > limit || text !== text.trim() ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(text)) return false;
  const plain = text.normalize('NFKC');
  const compact = plain.replace(/\s/gu, '');
  return !/\p{Nd}{6}|\[CQ:|(?:password|passwd|passphrase|api[_-]?key|access[_-]?key|token|secret|authorization|cookie|otp|sessionid)["']?[:=].|-----begin.*privatekey/iu.test(compact) &&
    !/bearer\s+[a-z0-9_./+=-]+|(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{6,}/iu.test(plain) &&
    !/[a-z][a-z0-9+.-]*:\/\/[^/\s]*@|[?&](?:key|code|sig|signature|auth)=|(?:^|[^0-9a-f])[0-9a-f]{12}(?![0-9a-f])|[md]_[a-f0-9]{12}|\/(?:approve|confirm)/iu.test(compact) &&
    !/授权|撤权|审批|确认委托|拒绝委托|口令|验证码|确认码|短回执|密码|密钥|令牌|私钥|助记词|凭据|撤销项目跟进/u.test(compact.replace(/[\p{P}\p{S}]/gu, ''));
}

export function validTrackPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
      Object.keys(plan).sort().join(',') !== 'acceptance,count,goal,steps,time,weekday' ||
      !Number.isInteger(plan.weekday) || plan.weekday < 1 || plan.weekday > 7 ||
      typeof plan.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(plan.time) ||
      !Number.isInteger(plan.count) || plan.count < 2 || plan.count > 26 ||
      !Array.isArray(plan.steps) || plan.steps.length < 2 || plan.steps.length > 5 ||
      Object.keys(plan.steps).length !== plan.steps.length) return false;
  return validTrackText(plan.goal, 80) && validTrackText(plan.acceptance, 80) &&
    [...plan.steps].every(step => validTrackText(step, 40) && !/[;；]/u.test(step)) &&
    new Set(plan.steps.map(step => step.normalize('NFKC').replace(/\s/gu, ''))).size === plan.steps.length;
}

export function validRequest(body, internal = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (body.op === 'desktopToolQuery' || body.op === 'desktopToolApply') return validDesktopToolBody(body);
  const keys = Object.keys(body).sort().join(',');
  if (body.op === 'trackConnect') return keys === 'op,plan' && validTrackPlan(body.plan);
  if (body.op === 'trackRead' || body.op === 'trackClose') return keys === 'op';
  if (body.op === 'trackDecide') return keys === 'accept,id,op,turn' && typeof body.accept === 'boolean' &&
    typeof body.id === 'string' && /^[a-f0-9]{32}$/.test(body.id) &&
    typeof body.turn === 'string' && /^[a-f0-9]{32}$/.test(body.turn);
  if (body.op === 'memoryConnect' && keys === 'collect,op') return body.collect === 'draft-v1';
  if (['memoryConnect', 'memoryRead', 'memoryInbox', 'memoryDraftInbox', 'memoryClose'].includes(body.op)) return keys === 'op';
  if (typeof body.op === 'string' && body.op.startsWith('memory')) {
    const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
    if (!id(body.turn) || !id(body.revision)) return false;
    if (body.op === 'memoryReply') return keys === 'ask,id,mobile,op,revision,text,turn' &&
      id(body.id) && id(body.ask) && id(body.mobile) && body.turn !== body.ask &&
      typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 740 &&
      body.text === body.text.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(body.text.replaceAll('\n', '')) &&
      !/\[CQ:/iu.test(body.text.normalize('NFKC').replace(/\s/gu, ''));
    if (body.op === 'memoryForget' || body.op === 'memoryExport') {
      return keys === 'id,op,revision,turn' && id(body.id);
    }
    if (typeof body.text !== 'string' || !body.text || body.text !== body.text.trim() ||
        /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(body.text)) return false;
    if (body.op === 'memoryAsk') return id(body.id) && body.text.length <= 160 &&
      (keys === 'id,op,revision,text,turn' || (id(body.mobile) &&
        (keys === 'id,mobile,op,revision,text,turn' ||
          (internal === true && body.localOnly === true && keys === 'id,localOnly,mobile,op,revision,text,turn'))));
    return body.op === 'memorySave' && keys === 'days,id,kind,op,revision,sensitivity,text,turn' &&
      (body.id === '' || id(body.id)) && ['private', 'local'].includes(body.sensitivity) &&
      ['fact', 'identity', 'preference', 'relationship', 'project', 'event', 'task'].includes(body.kind) &&
      [1, 7, 30, 90].includes(body.days) && body.text.length <= 240;
  }
  if (typeof body.op === 'string' && /^(?:quiet|quota|pause|companion)(?:Connect|Read|Close)$/.test(body.op)) return keys === 'op';
  if (['quietSave', 'quotaSave', 'pauseSave', 'companionSave'].includes(body.op)) {
    if (typeof body.revision !== 'string' || !/^[a-f0-9]{32}$/.test(body.revision) ||
        typeof body.turn !== 'string' || !/^[a-f0-9]{32}$/.test(body.turn)) return false;
    switch (body.op) {
      case 'quietSave': return keys === 'op,revision,rule,turn' && validQuietRule(body.rule);
      case 'quotaSave': return keys === 'limit,op,revision,turn' && validQuotaLimit(body.limit);
      case 'pauseSave': return keys === 'op,paused,revision,turn' && (body.paused === true || body.paused === null);
      case 'companionSave': return keys === 'blocked,op,revision,turn' && [null, 'both', 'topic', 'followup'].includes(body.blocked);
    }
  }
  if (['preferenceConnect', 'preferenceRead', 'preferenceClose'].includes(body.op)) return keys === 'op';
  if (body.op === 'preferenceSave') return keys === 'op,revision,style,turn' &&
    ['default', 'brief', 'conclusion', 'steps'].includes(body.style) &&
    typeof body.revision === 'string' && /^[a-f0-9]{32}$/.test(body.revision) &&
    typeof body.turn === 'string' && /^[a-f0-9]{32}$/.test(body.turn);
  if (['proposalConnect', 'proposalRead', 'proposalClose'].includes(body.op)) return keys === 'op';
  if (body.op === 'proposalDecide') return keys === 'accept,id,op,turn' && typeof body.accept === 'boolean' &&
    typeof body.id === 'string' && /^[a-f0-9]{32}$/.test(body.id) &&
    typeof body.turn === 'string' && /^[a-f0-9]{32}$/.test(body.turn);
  if (['mailConnect', 'mailRead', 'mailClose'].includes(body.op)) return keys === 'op';
  if (typeof body.op === 'string' && body.op.startsWith('mail')) {
    if (typeof body.turn !== 'string' || !/^[a-f0-9]{32}$/.test(body.turn)) return false;
    if (body.op === 'mailFetch' || body.op === 'mailDrafts') return keys === 'alias,op,turn' &&
      typeof body.alias === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(body.alias);
    if (typeof body.id !== 'string') return false;
    if (body.op === 'mailDelete') return keys === 'id,op,turn' && /^d_[a-f0-9]{12}$/.test(body.id);
    return body.op === 'mailSave' && keys === 'body,id,op,turn' && /^m_[a-f0-9]{12}$/.test(body.id) &&
      typeof body.body === 'string' && body.body.length > 0 && body.body.length <= 400 &&
      body.body === body.body.trim() && !/[\[\]\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]|\s{2}/u.test(body.body);
  }
  if (body.op === 'dialogConnect' && (body.recover === 'context' || body.recover === 'continue')) {
    if (!internal) return keys === 'dual,op,recover' && body.dual === true;
    return keys === 'dual,historyKey,op,recover' && body.dual === true &&
      typeof body.historyKey === 'string' && /^[a-f0-9]{64}$/.test(body.historyKey);
  }
  if (body.op === 'dialogConnect' && keys === 'dual,op,recover') {
    return body.dual === true && (body.recover === 'once' || body.recover === 'return');
  }
  if (body.op === 'dialogConnect' && keys === 'dual,duration,op') {
    return body.dual === true && body.duration === 'page-v1';
  }
  if (body.op === 'dialogConnect' && keys === 'dual,op') return body.dual === true;
  if (body.op === 'dialogConnect' && keys === 'op,resume') return body.resume === true;
  if (['dialogConnect', 'dialogRead', 'dialogClose'].includes(body.op)) return keys === 'op';
  if (typeof body.op === 'string' && body.op.startsWith('dialog')) {
    const id = s => typeof s === 'string' && /^[a-f0-9]{32}$/.test(s);
    if (body.op === 'dialogPulse') return internal ? keys === 'model,op' && typeof body.model === 'boolean' : keys === 'op';
    if (body.op === 'dialogWatch') return id(body.revision) && (keys === 'op,revision' ||
    (keys === 'op,revision,tasks' && body.tasks === 'displayed-v1'));
    if (body.op === 'dialogContext') return keys === 'draftBytes,op,revision' && id(body.revision) &&
      Number.isSafeInteger(body.draftBytes) && body.draftBytes >= 0 && body.draftBytes <= 1440;
    if (!id(body.turn)) return false;
    if (body.op === 'dialogSlot') return keys === 'goal,op,slot,turn' && id(body.slot) &&
      typeof body.goal === 'string' && !!body.goal.trim() && body.goal === body.goal.trim() && body.goal.length <= 200 &&
      !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(body.goal);
    if (body.op === 'dialogShare') return keys === 'id,op,revision,turn' && id(body.revision) && id(body.id);
    if (body.op === 'dialogSync') {
      const weather = Object.hasOwn(body, 'weather'), web = Object.hasOwn(body, 'web');
      if (Object.hasOwn(body, 'tasks')) return keys === 'op,revision,tasks,turn' &&
        body.tasks === 'counts-v1' && id(body.revision);
      return keys === 'op,revision,turn' + (weather ? ',weather' : '') + (web ? ',web' : '') &&
        (!weather || body.weather === 'city-v1') && (!web || body.web === 'query-v1') && id(body.revision);
    }
    if (['dialogUnshare', 'dialogClear', 'dialogSyncOff'].includes(body.op)) return keys === 'op,revision,turn' && id(body.revision);
    if (body.op === 'dialogDecide') return keys === 'accept,op,ticket,turn' && id(body.ticket) && typeof body.accept === 'boolean';
    if (typeof body.text !== 'string' || /[\p{Cc}\p{Bidi_Control}]/u.test(body.text.replaceAll('\n', ''))) return false;
    if (body.op === 'dialogFinish') return internal && keys === 'op,text,turn' && body.text.length <= 740;
    const versioned = Object.hasOwn(body, 'revision');
    const scoped = Object.hasOwn(body, 'taskAccess');
    if (scoped && (!versioned || body.taskAccess !== true || (internal && body.model !== true))) return false;
    const sendKeys = scoped ? 'op,revision,taskAccess,text,turn' : versioned ? 'op,revision,text,turn' : 'op,text,turn';
    return body.op === 'dialogSend' && (!versioned || id(body.revision)) &&
      (internal ? keys === 'model,' + sendKeys && typeof body.model === 'boolean' : keys === sendKeys) &&
      !!body.text.trim() && body.text.length <= 480;
  }
  if (['readingConnect', 'readingClose', 'appConnect', 'appRead', 'appClose'].includes(body.op)) return keys === 'op';
  if (body.op === 'slots') return keys === 'day,minutes,op' && ['today', 'tomorrow'].includes(body.day) &&
    [30, 60].includes(body.minutes);
  if (body.op === 'readingRecall') return keys === 'op';
  if (body.op === 'readingCandidates') return keys === 'op,page' && Number.isSafeInteger(body.page) &&
    body.page >= 0 && body.page < 34;
  if (body.op === 'readingPick') return keys === 'id,op,ticket' && typeof body.id === 'string' &&
    /^p_[a-f0-9]{16}$/.test(body.id) && typeof body.ticket === 'string' && /^[a-f0-9]{32}$/.test(body.ticket);
  if (body.op === 'readingList') return keys === 'op,page' && Number.isSafeInteger(body.page) && body.page >= 0 && body.page < 20;
  if (body.op === 'readingLocate') return keys === 'id,op,page' && Number.isSafeInteger(body.page) &&
    body.page >= 0 && body.page < 20 && typeof body.id === 'string' && /^p_[a-f0-9]{16}$/.test(body.id);
  if (body.op === 'appPrepare') return keys === 'enabled,id,op,revision' &&
    ['paper', 'github', 'calendarMorning', 'rssDigest', 'weeklyReview'].includes(body.id) &&
    typeof body.enabled === 'boolean' && typeof body.revision === 'string' && /^[a-f0-9]{64}$/.test(body.revision);
  if (['appApply', 'appCancel'].includes(body.op)) return keys === 'op,ticket' &&
    typeof body.ticket === 'string' && /^[a-f0-9]{32}$/.test(body.ticket);
  if (['connect', 'disconnect', 'activity', 'today', 'tomorrow', 'approvals'].includes(body.op)) return keys === 'op';
  if (body.op === 'locate') return keys === 'id,op' && typeof body.id === 'string' && /^c_[a-f0-9]{16}$/.test(body.id);
  if (!Number.isSafeInteger(body.page) || body.page < 0 || body.page > 100000) return false;
  if (body.op === 'export') return body.page === 0 ? keys === 'op,page' :
    keys === 'op,page,revision' && typeof body.revision === 'string' && /^[a-f0-9]{64}$/.test(body.revision);
  if (body.op === 'list') return keys === 'op,page';
  if (!['pause', 'resume', 'reschedule', 'cancel', 'complete'].includes(body.op) ||
      typeof body.id !== 'string' || !/^c_[a-f0-9]{16}$/.test(body.id) ||
      typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) return false;
  if (body.op === 'reschedule' || (body.op === 'resume' && body.time !== undefined)) {
    return keys === 'id,op,page,revision,time' && typeof body.time === 'string' &&
      /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(body.time);
  }
  return keys === 'id,op,page,revision';
}

// A fresh key belongs to one bridge generation or one DSH owner view.
// The two directions have independent keys. Include both identities in HKDF.
export function createIdentity() {
  const pair = createECDH('prime256v1');
  const publicKey = pair.generateKeys('hex', 'compressed');
  function key(remote, outgoing) {
    if (!isPublicKey(remote) || remote === publicKey) throw new Error('invalid peer');
    const shared = pair.computeSecret(Buffer.from(remote, 'hex'));
    const info = outgoing ? publicKey + remote : remote + publicKey;
    return hkdfSync('sha256', shared, 'xiaojingyu/tasks/v1', info, 32);
  }
  function seal(remote, body) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(remote, true), iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(body), 'utf8'), cipher.final()]);
    return { from: publicKey, packet: Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url') };
  }
  function open(envelope) {
    if (typeof envelope?.packet !== 'string' || !/^[\w-]+$/.test(envelope.packet)) throw new Error('invalid packet');
    const data = Buffer.from(envelope.packet, 'base64url');
    if (data.length <= 28 || data.toString('base64url') !== envelope.packet) throw new Error('invalid size');
    const dec = createDecipheriv('aes-256-gcm', key(envelope.from, false), data.subarray(0, 12));
    dec.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([dec.update(data.subarray(28)), dec.final()]).toString('utf8'));
  }
  return { publicKey, seal, open };
}

export function smallFile(dir, file, limit) {
  const filename = path.join(dir, file);
  for (let attempt = 0; ; attempt++) {
    try {
      const before = fs.lstatSync(filename);
      if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new Error('invalid runtime file');
      const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const now = fs.fstatSync(fd);
        if (now.dev !== before.dev || now.ino !== before.ino || !now.isFile() || now.nlink !== 1) throw new Error('changed');
        const data = Buffer.alloc(limit + 1);
        const count = fs.readSync(fd, data, 0, data.length, 0);
        if (count > limit || count !== now.size) throw new Error('size');
        return data.toString('utf8', 0, count).trim();
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (attempt === 0 && error?.message === 'changed') continue;
      throw error;
    }
  }
}

// An owner connection and a healthy bridge alone do not prove a live grant.
// Re-read the sealed turn on every check, even while the UI is not polling.
// A failed check permanently invalidates this job (including its final text).
export function liveDialogTurn(dir, identity, remote, nonce, turn, until, sentAt) {
  let failed = false, packet, stamp = sentAt, deadline, last = sentAt;
  return () => {
    if (failed) return false;
    try {
      const raw = smallFile(dir, 'workspace-dialog-live.json', 2048);
      const now = Date.now(), tick = performance.now();
      if (raw !== packet) {
        const envelope = JSON.parse(raw);
        if (envelope?.from !== remote || Object.keys(envelope).sort().join(',') !== 'from,packet') throw Error();
        const data = identity.open(envelope);
        if (!data || Object.keys(data).sort().join(',') !== 'at,nonce,turn,until' ||
            data.nonce !== nonce || data.turn !== turn || data.until !== until ||
            !Number.isSafeInteger(data.at) || data.at < stamp || data.at > now) throw Error();
        if (!packet || data.at > stamp) deadline = tick + 6000 - (now - data.at);
        stamp = data.at;
        packet = raw;
      }
      if (now < last || now < stamp || now >= until || now - stamp >= 6000 || tick >= deadline) throw Error();
      last = now;
      return true;
    } catch {
      failed = true;
      return false;
    }
  };
}

// Publish a complete envelope without overwriting another client's request.
// A dangling link or a full slot is an error, never a reason to delete a file.
export function postRequest(dir, envelope) {
  const target = path.join(dir, requestFile);
  const temp = target + '.' + randomBytes(12).toString('hex') + '.tmp';
  const data = JSON.stringify(envelope);
  if (data.length > 4096 || !fs.lstatSync(dir).isDirectory()) throw new Error('unavailable');
  fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
  try { fs.linkSync(temp, target); }
  finally { fs.unlinkSync(temp); }
}
