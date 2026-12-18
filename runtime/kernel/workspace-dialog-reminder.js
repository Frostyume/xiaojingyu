// Only translate explicit one-off times into the existing bridge grammar.
// Absolute dates, timezone transitions and past times are checked by the caller.
const relative = /^(半|[1-9]\d{0,3}|[一二两三四五六七八九十]{1,3}) *(分钟|个?小时|天) *后/u;
const clock = /^(今天|明天|后天|今早|明早|今晚|明晚|下周[一二三四五六日天]|\d{4}-\d\d-\d\d) *(凌晨|早上|上午|中午|下午|晚上)? *(\d{1,2}|[零一二两三四五六七八九十]{1,3}) *(?:[:：]([0-5]\d)|点(半|整(?=$|[，, ]|提醒我)|钟|(?:\d{1,2}|[零一二三四五六七八九十]{1,3})分|\d{1,2}(?=$|[，, ]|提醒我))?)/u;
const shortDays = new Map([['今早', '早上'], ['明早', '早上'], ['今晚', '晚上'], ['明晚', '晚上']]);
const digits = '零一二三四五六七八九';
function number(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === '两') return 2;
  if (text.length === 1 && digits.includes(text)) return digits.indexOf(text);
  const match = /^([二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(text);
  return match ? (match[1] ? digits.indexOf(match[1]) : 1) * 10 + digits.indexOf(match[2]) : NaN;
}

function readTime(value) {
  const interval = relative.exec(value);
  if (interval) {
    const unit = interval[2].replace('个', '');
    if (interval[1] === '半') return unit === '小时' ? { length: interval[0].length, stamp: '30分钟后' } : null;
    const count = number(interval[1]);
    if (count > 0) return { length: interval[0].length, stamp: count + unit + '后' };
    return null;
  }
  const match = clock.exec(value);
  if (!match) return null;
  const [, rawDay, qualifier, rawHour, digital, spoken] = match;
  const short = shortDays.get(rawDay);
  if (short && qualifier) return null;
  const day = short ? rawDay[0] + '天' : rawDay;
  const period = short || qualifier;
  let hour = number(rawHour);
  const minutes = digital ?? spoken ?? '0';
  const minute = minutes === '半' ? 30 : ['整', '钟'].includes(minutes) ? 0 :
    number(minutes.replace(/分$/, '').replace(/^零(?=[一二三四五六七八九]$)/, ''));
  if (!(hour >= 0 && hour < 24 && minute >= 0 && minute < 60)) return null;
  if (period === '中午') {
    if (hour !== 12) return null;
  } else if (period === '凌晨') {
    if (hour > 5) return null;
  } else if (period) {
    if (hour < 1 || hour > 11) return null;
    if (period === '下午' || period === '晚上') hour += 12;
  } else if (!/^\d+$/.test(rawHour) && hour > 0 && hour < 12) {
    // Bare spoken hours like “明天三点” do not determine AM or PM.
    return null;
  }
  return { length: match[0].length, stamp: day + ' ' + hour + ':' + String(minute).padStart(2, '0'),
    afternoon: period === '下午' };
}

const prefix = /^(?:(?:请|麻烦你?|能不能|能否|可以) *)?(?:(?:帮我|帮忙|给我) *)?(?:在 *)?/u;
const timeHint = /^(?:今|明|后天|大后天|下周|下个|这周|本周|周|星期|每|早|晚|上午|下午|中午|午夜|凌晨|等|过|待会|稍|大约|大概|尽快|有空|到时|记得|定时|马上|随时|半|[零一二两三四五六七八九十\d])/u;
const ambiguous = /^(?:左右|前后|之后|之前|以后|以前|多钟|不到|差不多|的时候|或者?|再过|[，,。！!？?]|[:：]\d)|(?:每天|每日|每周|每月|每隔)|[零一二两三四五六七八九十\d]+(?:点(?:钟|半|整)?|[:：]\d\d)|(?:半|[一二两三四五六七八九十\d]+)(?:个?小时|分钟|天)后/u;

// Follow-ups either name a reminder or give a complete replacement clock.
// Never treat text that merely mentions a time as authority to edit a task.
const refer = /^(?:把|将)?(?:刚才|刚刚|刚才的|刚刚的)?(?:这个|那个|这条|那条|这个新的|这次|刚建的)?提醒(?:时间)?/u;
const modify = /^(?:改成|改为|改到|改在|调整到|调整为|设为|定在|换成|换到|推迟到|提前到)/u;
const cancel = /^(?:取消掉?|撤销掉?|删掉|删除)$/u;
const complete = /^(?:请)?(?:帮我)?(?:把|将)?(?:(?:刚才|刚刚)的?(?:这个|那个|这条|那条)?|这个|那个|这条|那条)提醒[，, ]?(?:我?(?:已(?:经)?(?:办完|做完|完成)了?|(?:办完|做完|完成)了)|标记为(?:已)?完成)[。！!]?$/u;
const suffix = /(?:吧|就行|好了)?[。！!]?$/u;
const shortClock = /^(?:凌晨|早上|上午|中午|下午|晚上)?(?:\d{1,2}|[零一二两三四五六七八九十]{1,3})(?:点|[:：])/u;
const compactText = text => text.normalize('NFKC').replace(/[\s\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '').replace(prefix, '');

function followup(text, compact, day, afternoon) {
  const body = text.replace(prefix, '').replace(suffix, '').trim();
  const named = refer.exec(body);
  const rest = named ? body.slice(named[0].length).trim() : body;
  if (/^(?:把|将)?(?:刚才|刚刚)的?(?:那个|这个|那条|这条)取消掉?$/.test(body)) return { op: 'cancel' };
  // Always relative to the event clock. “再提前” could instead mean an
  // additional offset from an earlier notice, so require clarification.
  const early = /^提前 *(半|[1-9]\d{0,3}|[一二两三四五六七八九十]{1,3}) *(分钟|个?小时) *提醒我?$/.exec(rest);
  if (early) {
    const minutes = early[2] === '分钟' ? number(early[1]) : early[1] === '半' ? 30 : number(early[1]) * 60;
    if (minutes >= 1 && minutes <= 1440) return { op: 'advance', minutes };
  }
  if (/^(?:再)?提前.*提醒(?:我|(?:吧|就行|好了)?[。！!？?]?$)/.test(compact)) return { op: 'clarify' };
  if ((named && cancel.test(rest)) || (/^(?:取消|撤销|删除)/.test(body) &&
      body.slice(2).trim().replace(refer, '') === '' && body.length > 2)) return { op: 'cancel' };
  const verb = modify.exec(rest);
  const value = (verb ? rest.slice(verb[0].length) : rest.replace(/^(?:那就|就)/u, '')).trim();
  const explicit = verb && (named || timeHint.test(value));
  const dateClock = readTime(value);
  if (explicit || day) {
    if (dateClock && dateClock.length === value.length) return { op: 'adjust', stamp: dateClock.stamp, afternoon: dateClock.afternoon };
    if (day && shortClock.test(value)) {
      // Only an explicitly stated afternoon carries forward. Never infer
      // one from a date, a 24-hour clock, an evening or the current hour.
      const spoken = /^([1-9]|[一二两三四五六七八九十]{1,2})点/.exec(value);
      const inherit = verb && afternoon && spoken && number(spoken[1]) <= 11;
      // A bare “4点” is as ambiguous as “四点”. Keep explicit 04:00 and
      // qualified clocks available without silently choosing the morning.
      if (spoken && !inherit && number(spoken[1]) <= 11) return { op: 'clarify' };
      const full = day + ' ' + (inherit ? '下午' : '') + value;
      const parsed = readTime(full);
      if (parsed && parsed.length === full.length) return { op: 'adjust', stamp: parsed.stamp, afternoon: parsed.afternoon };
    }
  }
  if (explicit || (day && (verb || /^(?:凌晨|早上|上午|中午|下午|晚上|明早|明晚)$/.test(value) ||
      (shortClock.test(value) && /(?:点|分|半|整|左右|[\d])$/.test(value)))) ||
      (modify.test(compact) && timeHint.test(compact.replace(modify, ''))) ||
      /^(?:(?:把|将)?(?:刚才|刚刚|那个|这个|那条|这条).{0,8}提醒|(?:取消|删除|撤销).{0,8}提醒|确认(?:改期|取消提醒|完成提醒)|放弃更改)/u.test(compact)) {
    return { op: 'clarify' };
  }
  return null;
}

export function dialogReminderCommand(text) {
  return typeof text === 'string' && (/^(?:确认|取消)(?:这条|这个)?提醒[。！!，, ]?$/.test(text.trim()) ||
    dialogReminder(text.trim()) !== null);
}

export function dialogReminder(text, day = null, afternoon = false) {
  // Do not strip question prefixes or punctuation before this decision.
  if (complete.test(text)) return { op: 'complete' };
  const compact = compactText(text);
  if (!compact.startsWith('提醒我') && !(compact.includes('提醒我') && timeHint.test(compact)) &&
      !/^委托(?: |今天|明天|后天|下周|[1-9])/.test(text.replace(prefix, ''))) return followup(text, compact, day, afternoon);
  const help = { op: 'help' };
  if (text.length > 480 || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text)) return help;
  let body = text.replace(prefix, '').replace(/。$/, '');
  const direct = /^(提醒我|委托) *(?:在 *)?/u.exec(body);
  if (direct) body = body.slice(direct[0].length);
  const time = readTime(body);
  if (!time) {
    const date = /^(今天|明天|后天|下周[一二三四五六日天]|\d{4}-\d\d-\d\d)[，, ]*/u.exec(body);
    if (!date || direct?.[1] === '委托') return help;
    const rest = body.slice(date[0].length);
    if (!direct && !rest.startsWith('提醒我')) return help;
    const goal = rest.replace(/^提醒我[，, ]*/, '');
    if (!goal || ambiguous.test(goal) || (direct && timeHint.test(goal))) return help;
    return { op: 'date', day: date[1], goal };
  }
  let rest = body.slice(time.length);
  const delimiter = /^[，, ]*提醒我[，, ]*/.exec(rest);
  if (delimiter) rest = rest.slice(delimiter[0].length);
  else {
    // In the compact time-first form the timestamp ends at “提醒我”.
    // In “提醒我…”, guard against consuming only the first part of a time.
    if (/^(?:前|后|差|多|至|上下|附近|分钟后|个?小时后|[到和](?:明|今|下|后|早|晚|\d|[一二两三四五六七八九十]))/.test(rest)) return help;
    if (!direct || (direct[1] === '委托' && !/^[，, ]/.test(rest)) ||
        /^[\d零一二两三四五六七八九十]/.test(rest)) return help;
    rest = rest.replace(/^[，, ]+/, '');
  }
  if (!rest || ambiguous.test(rest)) return help;
  return { op: 'prepare', stamp: time.stamp, goal: rest, afternoon: time.afternoon };
}
