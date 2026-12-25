// 双端万能控制平面（0-Token 确定性自然语言解析器 + 配置持久化回读校验执行器）。
// 严格区分询问句与祈使修改句：询问句绝不误改任何配置。
// 公仓统一使用 simulation.* 方言（零 socialV2）。

const QUESTION_RE = /(?:吗[？?！!。]*$|[？?]$|^(?:请问|帮我看看|查一下|查看)?(?:现在|目前|当前)?(?:有哪些|哪些|有没有|是不是|开了吗|关了吗|启用了吗|停用了吗|状态|多少|统计|情况))/u;
const STATUS_ONLY_RE = /^(?:查看|查询|看看|检查|查一下|汇报)?(?:一下)?(?:现在|目前|当前)?(?:所有|全部)?(?:功能)?(?:开关|配置|设置)(?:状态|列表|情况)?[。！!]*$/u;
const TOKEN_STATS_RE = /^(?:查看|查询|看看|统计|汇报)?(?:一下)?(?:省\s*token|token\s*调控|token\s*统计|节省\s*token)(?:统计|情况|数据|状态)?[。！!]*$/iu;

const OFF_LEAD_RE = /^(?:请)?(?:帮我)?(?:关闭|关掉|关上|停用|禁用|暂停|取消开启|关了)\s*(.+?)(?:功能|开关|更新|通知)?[。！!]*$/u;
const OFF_TAIL_RE = /^(?:请)?(?:帮我)?把\s*(.+?)\s*(?:关闭|关掉|关上|停用|禁用|暂停|关了)[。！!]*$/u;
const ON_LEAD_RE = /^(?:请)?(?:帮我)?(?:打开|开启|启用|恢复|开一下|打开一下)\s*(.+?)(?:功能|开关|更新|通知)?[。！!]*$/u;
const ON_TAIL_RE = /^(?:请)?(?:帮我)?把\s*(.+?)\s*(?:打开|开启|启用|恢复|开了)[。！!]*$/u;

const TRIGGER_PATTERNS = Object.freeze([
  { target: 'mail', re: /^(?:读取|查看|检查|拉取|同步|查一下|看看)(?:一下)?(?:最新|今天|未读)?(?:的)?(?:邮件|邮箱)[。！!]*$/u },
  { target: 'calendar', re: /^(?:看看|查看|检查|读取|同步|查一下|汇报)(?:一下)?(?:我|今天|今日|最近|飞书)?(?:的)?(?:日程|日历|安排|会议)[。！!]*$/u },
  { target: 'github', re: /^(?:汇报|查看|检查|读取|同步|查一下|看看)(?:一下)?(?:仓库|github|pr|issue|代码库)(?:情况|动态|更新|状态)?[。！!]*$/iu },
  { target: 'paper', re: /^(?:抓取|拉取|查看|检查|读取|推荐|查一下|看看)(?:一下)?(?:今天|今日|最新|推荐)?(?:的)?论文(?:推荐|推送)?[。！!]*$/u },
  { target: 'dream', re: /^(?:立即|马上|现在)?(?:做梦|运行梦境|梦境整理|睡眠巩固|整理记忆|记忆整合)[。！!]*$/u },
  { target: 'curiosity', re: /^(?:查看|看看|检查|触发)?(?:主动追问|好奇心队列|追问队列)(?:状态|列表)?[。！!]*$/u },
]);

const REMINDER_LIST_RE = /^(?:查看|看看|列出|查一下|我有哪些|显示)(?:一下)?(?:我的)?(?:提醒|委托|闹钟|待办)(?:列表)?[。！!]*$/u;
const REMINDER_CANCEL_RE = /^(?:取消|删除|移除|关掉)(?:提醒|委托|闹钟)\s+(.+?)[。！!]*$/u;
const REMINDER_REL_RE = /^(?:请)?(?:在\s*)?(\d{1,4})\s*(分钟|小时|天|秒)(?:后|之后)\s*提醒我\s*(.+?)[。！!]*$/u;
const REMINDER_REL_LEAD_RE = /^(?:请)?(?:帮我)?提醒我\s*(\d{1,4})\s*(分钟|小时|天|秒)(?:后|之后)\s*(.+?)[。！!]*$/u;
const REMINDER_DAY_RE = /^(?:请)?(?:帮我)?(?:在\s*)?(今天|明天|后天)\s*(?:早上|上午|下午|晚上)?\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?\s*(?:分)?\s*提醒我\s*(.+?)[。！!]*$/u;
const REMINDER_DAY_LEAD_RE = /^(?:请)?(?:帮我)?提醒我\s*(今天|明天|后天)\s*(?:早上|上午|下午|晚上)?\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?\s*(?:分)?\s*(.+?)[。！!]*$/u;
const REMINDER_DAILY_RE = /^(?:请)?(?:每天|每日)\s*(?:早上|上午|下午|晚上)?\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?\s*(?:分)?\s*提醒我\s*(.+?)[。！!]*$/u;
const REMINDER_DAILY_LEAD_RE = /^(?:请)?(?:帮我)?提醒我\s*(?:每天|每日)\s*(?:早上|上午|下午|晚上)?\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?\s*(?:分)?\s*(.+?)[。！!]*$/u;

export const CONTROL_TARGETS = Object.freeze([
  // 生活管家核心与主动模块
  { id: 'lifeButler', label: '生活管家总闸', path: 'simulation.lifeButler.enabled', aliases: ['生活管家', 'lifeButler', 'life'] },
  { id: 'paper', label: '论文推送', path: 'simulation.lifeButler.modules.paper.enabled', aliases: ['论文推送', '论文推荐', '论文', 'paper'] },
  { id: 'mailDigest', label: '邮件实时提醒', path: 'simulation.lifeButler.modules.mailDigest.enabled', aliases: ['邮件实时提醒', '每日邮箱巡检', '邮箱巡检', '邮件摘要', '邮件提醒', 'mailDigest', 'mail'] },
  { id: 'mailWatch', label: '邮件增量监听', path: 'simulation.lifeButler.modules.mailDigest.watchEnabled', aliases: ['邮件增量监听', '邮件监听', '邮箱监听', 'mailWatch'] },
  { id: 'calendarMorning', label: '日历晨报', path: 'simulation.lifeButler.modules.calendarMorning.enabled', aliases: ['日历晨报', '日程晨报', '晨报', '飞书日历晨报', 'calendarMorning'] },
  { id: 'calendarEventReminder', label: '日程提前提醒', path: 'simulation.lifeButler.modules.calendarMorning.eventReminderEnabled', aliases: ['日程提前提醒', '日程提醒', '飞书日程提醒', '会议提前提醒', 'eventReminder'] },
  { id: 'calendarChangeAlert', label: '日程变更提醒', path: 'simulation.lifeButler.modules.calendarMorning.changeAlertEnabled', aliases: ['日程变更提醒', '日程变动提醒', 'changeAlert'] },
  { id: 'github', label: 'GitHub 监控', path: 'simulation.lifeButler.modules.github.enabled', aliases: ['github监控', '仓库监控', 'github', '仓库汇报'] },
  { id: 'githubDiscover', label: 'GitHub 兴趣发现', path: 'simulation.lifeButler.modules.githubDiscover.enabled', aliases: ['github兴趣发现', '开源发现', 'github发现', 'githubDiscover'] },
  { id: 'rssDigest', label: 'RSS 摘要', path: 'simulation.lifeButler.modules.rssDigest.enabled', aliases: ['rss摘要', 'rss推送', 'rss', '播客摘要', 'rssDigest'] },
  { id: 'weeklyReview', label: '每周回顾', path: 'simulation.lifeButler.modules.weeklyReview.enabled', aliases: ['每周回顾', '周报', 'weeklyReview'] },
  { id: 'lifeDigest', label: '早晚生活简报', path: 'simulation.lifeButler.digest.enabled', aliases: ['早晚生活简报', '生活简报', '早晚简报', 'lifeDigest'] },
  { id: 'lifeQuietHours', label: '夜间静默', path: 'simulation.lifeButler.quietHours.enabled', aliases: ['夜间静默', '静默时段', '免打扰', '安静时段', 'quietHours'] },
  // 社交与陪伴
  { id: 'signature', label: '个性签名更新', path: 'simulation.signature.enabled', aliases: ['个性签名更新', '个性签名', '自动签名', '签名', 'signature'] },
  { id: 'qzone', label: '空间说说', path: 'simulation.innerLife.qzone.enabled', aliases: ['空间说说', 'qq空间', '发说说', '空间', 'qzone'] },
  { id: 'dailyReport', label: '每日群报', path: 'simulation.dailyReport.enabled', aliases: ['每日群报', '群日报', 'dailyReport'] },
  { id: 'innerLife', label: '内心活动', path: 'simulation.innerLife.enabled', aliases: ['内心活动', '内心会话', '内心', 'innerLife'] },
  { id: 'proactive', label: '主动私聊', path: 'simulation.proactive.enabled', aliases: ['主动私聊', '主动搭话', '主动找我', 'proactive'] },
  { id: 'relationships', label: '群友关系', path: 'simulation.relationships.enabled', aliases: ['群友关系', '好感度', '关系', 'relationships'] },
  { id: 'sticker', label: '表情包', path: 'simulation.sticker.enabled', aliases: ['表情包', '发表情', 'sticker'] },
  { id: 'voice', label: '语音回复', path: 'simulation.voice.enabled', aliases: ['语音回复', '发语音', '语音', 'voice'] },
  { id: 'budget', label: 'Token 预算', path: 'simulation.budget.enabled', aliases: ['token预算', '预算限制', 'budget'] },
  { id: 'socialDigest', label: '社交摘要', path: 'simulation.socialMemory.enabled', aliases: ['社交摘要', '社会记忆', 'socialDigest', 'socialMemory'] },
  // 认知、梦境、追问与省 Token
  { id: 'sleepConsolidation', label: '梦境整理', path: 'sleepConsolidation.enabled', aliases: ['梦境整理', '睡眠巩固', '做梦', '梦境', '记忆整合', 'sleepConsolidation'] },
  { id: 'curiosityLoop', label: '主动追问', path: 'curiosityLoop.enabled', aliases: ['主动追问', '认知追问', '好奇心循环', '自动追问', 'curiosityLoop'] },
  { id: 'tokenGovernor', label: '省 Token 调控器', path: 'tokenGovernor.enabled', aliases: ['省token调控器', '省token', 'token调控器', 'tokenGovernor'] },
  { id: 'pkm', label: '本地知识库索引', path: 'pkm.enabled', aliases: ['本地知识库', '知识库索引', '知识库', 'pkm'] },
  { id: 'reminder', label: '提醒功能', path: 'simulation.reminders.enabled', aliases: ['提醒功能', '提醒', 'reminder', 'reminders'] },
  { id: 'followUp', label: '跟进追问', path: 'curiosityLoop.enabled', aliases: ['跟进追问', '自动跟进', 'followUp'] },
  { id: 'webSearch', label: '联网搜索', path: 'webSearch.enabled', aliases: ['联网搜索', '搜索', 'webSearch'] },
  { id: 'commitments', label: '委托提醒引擎', path: 'simulation.commitments.enabled', aliases: ['委托提醒', '委托引擎', 'commitments'] },
]);

const PARAM_RULES = Object.freeze([
  {
    key: 'simulation.lifeButler.modules.paper.time',
    label: '论文推送时间',
    kind: 'time',
    re: /^(?:请)?(?:把\s*)?(?:论文推送|论文推荐|论文)(?:的)?(?:时间|时刻)?\s*(?:改成|改到|调整为|设置为|定在|设为)\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?(?:分)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.calendarMorning.time',
    label: '日历晨报时间',
    kind: 'time',
    re: /^(?:请)?(?:把\s*)?(?:日历晨报|日程晨报|晨报)(?:的)?(?:时间|时刻)?\s*(?:改成|改到|调整为|设置为|定在|设为)\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?(?:分)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.mailDigest.time',
    label: '邮件巡检时间',
    kind: 'time',
    re: /^(?:请)?(?:把\s*)?(?:邮件巡检|邮箱巡检|邮件摘要)(?:的)?(?:时间|时刻)?\s*(?:改成|改到|调整为|设置为|定在|设为)\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?(?:分)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.github.time',
    label: 'GitHub 监控时间',
    kind: 'time',
    re: /^(?:请)?(?:把\s*)?(?:github|仓库监控)(?:的)?(?:时间|时刻)?\s*(?:改成|改到|调整为|设置为|定在|设为)\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?(?:分)?[。！!]*$/iu,
  },
  {
    key: 'simulation.lifeButler.modules.paper.count',
    label: '论文推送数量',
    kind: 'int',
    min: 1,
    max: 20,
    re: /^(?:请)?(?:把\s*)?(?:论文推送|论文推荐|论文)(?:的)?(?:数量|篇数|条数)?\s*(?:改成|改到|调整为|设置为|设为)\s*(\d{1,3})\s*(?:篇|条|个)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.calendarMorning.reminderLeadMinutes',
    label: '日程提前提醒分钟数',
    kind: 'int',
    min: 5,
    max: 180,
    re: /^(?:请)?(?:把\s*)?(?:日程|会议|飞书日程)(?:提前)?\s*(\d{1,3})\s*分钟(?:提醒)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.calendarMorning.reminderLeadMinutes',
    label: '日程提前提醒分钟数',
    kind: 'int',
    min: 5,
    max: 180,
    re: /^(?:请)?(?:把\s*)?(?:日程提前提醒|日程提醒提前量)(?:改成|改到|调整为|设置为|设为)\s*(\d{1,3})\s*(?:分钟)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.mailDigest.watchIntervalMinutes',
    label: '邮件检查间隔（分钟）',
    kind: 'int',
    min: 2,
    max: 120,
    re: /^(?:请)?(?:把\s*)?(?:邮件|邮箱)(?:检查|轮询|监听)?间隔\s*(?:改成|改到|调整为|设置为|设为)\s*(\d{1,3})\s*(?:分钟)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.github.watchIntervalMinutes',
    label: 'GitHub 检查间隔（分钟）',
    kind: 'int',
    min: 5,
    max: 240,
    re: /^(?:请)?(?:把\s*)?(?:github|仓库)(?:检查|轮询|监听)?间隔\s*(?:改成|改到|调整为|设置为|设为)\s*(\d{1,3})\s*(?:分钟)?[。！!]*$/iu,
  },
]);

const QUIET_RANGE_RE = /^(?:请)?(?:把\s*)?(?:夜间静默|静默时段|免打扰)(?:时间|时段)?\s*(?:改成|改到|调整为|设置为|设为)\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?\s*(?:到|至|-|~|—)\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?[。！!]*$/u;

export const CONTROL_EXAMPLES = Object.freeze([
  '关闭个性签名更新',
  '把论文推送改到 10:00',
  '日程提前 15 分钟提醒',
  '邮件检查间隔改成 5 分钟',
  '夜间静默改成 23:00 到 08:00',
  '读取最新邮件',
  '看看我的日程',
  '30分钟后提醒我喝水',
  '提醒我 明天 09:30 开组会',
  '立即做梦整理',
  '查看省Token统计',
]);

function normalizeAlias(s) {
  return String(s ?? '').toLowerCase().replace(/[\s_.-]+/g, '').trim();
}

function formatHHMM(hRaw, mRaw) {
  const h = Number(hRaw);
  const m = mRaw === '半' ? 30 : (mRaw == null || mRaw === '' ? 0 : Number(mRaw));
  if (!Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(m) || m < 0 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function resolveControlTarget(rawName, extraTargets = []) {
  const needle = normalizeAlias(rawName);
  if (!needle) return null;
  const all = [...CONTROL_TARGETS, ...(Array.isArray(extraTargets) ? extraTargets : [])];
  for (const t of all) {
    if (normalizeAlias(t.id) === needle || normalizeAlias(t.label) === needle) return t;
    if (Array.isArray(t.aliases) && t.aliases.some((a) => normalizeAlias(a) === needle)) return t;
  }
  for (const t of all) {
    const label = normalizeAlias(t.label);
    if (label && (label.includes(needle) || needle.includes(label))) {
      if (needle.length >= 2) return t;
    }
    if (Array.isArray(t.aliases) && t.aliases.some((a) => {
      const al = normalizeAlias(a);
      return al.length >= 2 && (needle === al || (needle.length >= 3 && al.includes(needle)));
    })) return t;
  }
  return null;
}

export function isInterrogative(text) {
  return QUESTION_RE.test(String(text ?? '').trim());
}

export function parseUniversalOwnerCommand(text, { extraTargets = [], nowMs = Date.now() } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 240) return { matched: false };

  // 1. 状态与统计查询（只读，绝不改配置）
  if (STATUS_ONLY_RE.test(raw)) return { matched: true, action: 'status', readOnly: true };
  if (TOKEN_STATS_RE.test(raw)) return { matched: true, action: 'token_stats', readOnly: true };

  // 2. 询问句严格拦截（绝不误改任何配置）
  if (isInterrogative(raw)) {
    return { matched: false, reason: 'interrogative' };
  }

  // 3. 即时触发/只读数据源查询
  for (const p of TRIGGER_PATTERNS) {
    if (p.re.test(raw)) return { matched: true, action: 'trigger', target: p.target, readOnly: true };
  }

  // 4. 提醒查询 / 取消 / 创建
  if (REMINDER_LIST_RE.test(raw)) return { matched: true, action: 'reminder_list', readOnly: true };
  const cancelMatch = REMINDER_CANCEL_RE.exec(raw);
  if (cancelMatch) return { matched: true, action: 'reminder_cancel', query: cancelMatch[1].trim() };

  const relMatch = REMINDER_REL_RE.exec(raw) || REMINDER_REL_LEAD_RE.exec(raw);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2];
    const mult = unit === '秒' ? 1000 : unit === '分钟' ? 60_000 : unit === '小时' ? 3_600_000 : 86_400_000;
    const dueAt = nowMs + amount * mult;
    const message = relMatch[3].trim();
    if (amount > 0 && message && Number.isSafeInteger(dueAt)) {
      return { matched: true, action: 'reminder_create', dueAt, text: message, recurrence: null };
    }
  }

  const dailyMatch = REMINDER_DAILY_RE.exec(raw) || REMINDER_DAILY_LEAD_RE.exec(raw);
  if (dailyMatch) {
    let h = Number(dailyMatch[1]);
    if (/(下午|晚上)/.test(raw) && h < 12) h += 12;
    const hhmm = formatHHMM(h, dailyMatch[2]);
    const message = dailyMatch[3].trim();
    if (hhmm && message) {
      const [hh, mm] = hhmm.split(':').map(Number);
      const d = new Date(nowMs);
      d.setHours(hh, mm, 0, 0);
      if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
      return { matched: true, action: 'reminder_create', dueAt: d.getTime(), text: message, recurrence: 'daily', time: hhmm };
    }
  }

  const dayMatch = REMINDER_DAY_RE.exec(raw) || REMINDER_DAY_LEAD_RE.exec(raw);
  if (dayMatch) {
    let h = Number(dayMatch[2]);
    if (/(下午|晚上)/.test(raw) && h < 12) h += 12;
    const hhmm = formatHHMM(h, dayMatch[3]);
    const message = dayMatch[4].trim();
    if (hhmm && message) {
      const [hh, mm] = hhmm.split(':').map(Number);
      const d = new Date(nowMs);
      const offset = dayMatch[1] === '明天' ? 1 : dayMatch[1] === '后天' ? 2 : 0;
      d.setDate(d.getDate() + offset);
      d.setHours(hh, mm, 0, 0);
      if (d.getTime() <= nowMs) return { matched: false, reason: 'past-time' };
      return { matched: true, action: 'reminder_create', dueAt: d.getTime(), text: message, recurrence: null };
    }
  }

  // 5. 夜间静默区间参数
  const quietMatch = QUIET_RANGE_RE.exec(raw);
  if (quietMatch) {
    const start = formatHHMM(quietMatch[1], quietMatch[2]);
    const end = formatHHMM(quietMatch[3], quietMatch[4]);
    if (start && end) {
      return {
        matched: true,
        action: 'set_params',
        target: 'lifeQuietHours',
        targetLabel: '夜间静默时段',
        params: {
          'simulation.lifeButler.quietHours.start': start,
          'simulation.lifeButler.quietHours.end': end,
        },
      };
    }
  }

  // 6. 单字段高级参数修改
  for (const rule of PARAM_RULES) {
    const m = rule.re.exec(raw);
    if (!m) continue;
    if (rule.kind === 'time') {
      const hhmm = formatHHMM(m[1], m[2]);
      if (!hhmm) return { matched: true, action: 'error', error: `${rule.label} 时间格式无效` };
      return { matched: true, action: 'set_param', key: rule.key, label: rule.label, value: hhmm };
    }
    if (rule.kind === 'int') {
      const val = Number(m[1]);
      if (!Number.isInteger(val) || val < rule.min || val > rule.max) {
        return { matched: true, action: 'error', error: `${rule.label} 必须是 ${rule.min}–${rule.max} 的整数` };
      }
      return { matched: true, action: 'set_param', key: rule.key, label: rule.label, value: val };
    }
  }

  // 7. 功能开关（开 / 关）
  const offMatch = OFF_TAIL_RE.exec(raw) || OFF_LEAD_RE.exec(raw);
  if (offMatch) {
    const target = resolveControlTarget(offMatch[1], extraTargets);
    if (target) {
      return { matched: true, action: 'toggle', target: target.id, targetLabel: target.label, path: target.path, enabled: false };
    }
  }
  const onMatch = ON_TAIL_RE.exec(raw) || ON_LEAD_RE.exec(raw);
  if (onMatch) {
    const target = resolveControlTarget(onMatch[1], extraTargets);
    if (target) {
      return { matched: true, action: 'toggle', target: target.id, targetLabel: target.label, path: target.path, enabled: true };
    }
  }

  return { matched: false };
}

export function isAllowedControlPath(dottedPath, extraTargets = []) {
  const k = String(dottedPath ?? '').trim();
  if (!k) return false;
  if (CONTROL_TARGETS.some((t) => t.path === k)) return true;
  if (Array.isArray(extraTargets) && extraTargets.some((t) => t && t.path === k)) return true;
  if (PARAM_RULES.some((r) => r.key === k)) return true;
  if (k === 'simulation.lifeButler.quietHours.start' || k === 'simulation.lifeButler.quietHours.end') return true;
  return false;
}

export function getValueAtPath(obj, dottedPath) {
  const parts = String(dottedPath || '').split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setValueAtPath(obj, dottedPath, value) {
  const parts = String(dottedPath || '').split('.').filter(Boolean);
  if (!parts.length) return;
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

export async function executeUniversalOwnerCommand(cmd, ctx = {}) {
  const at = Number(ctx.now?.() ?? Date.now()) || Date.now();
  const governor = ctx.tokenGovernor || null;

  if (!cmd || !cmd.matched) {
    return { ok: false, matched: false, deterministic: false };
  }
  if (cmd.action === 'error') {
    return { ok: false, matched: true, deterministic: true, action: 'error', error: cmd.error, replyText: `参数无效：${cmd.error}` };
  }

  if (cmd.action === 'token_stats') {
    const snap = governor?.snapshot?.() || { enabled: false, deterministicCommands: 0, skippedIdleLlmCalls: 0, zeroTokenSyncs: 0, estimatedTokensSaved: 0 };
    return {
      ok: true,
      matched: true,
      deterministic: true,
      action: 'token_stats',
      verified: true,
      tokenGovernor: snap,
      replyText: `省 Token 调控器（${snap.enabled ? '已开启' : '已关闭'}）：确定性快路径 ${snap.deterministicCommands} 次、跳过空转反思 ${snap.skippedIdleLlmCalls} 次、零 Token 同步 ${snap.zeroTokenSyncs} 次，估算已省约 ${snap.estimatedTokensSaved} tokens。`,
      receipt: { at, action: 'token_stats', verified: true },
    };
  }

  if (cmd.action === 'status') {
    const features = typeof ctx.listFeatures === 'function' ? ctx.listFeatures() : [];
    const onCount = features.filter((f) => f.enabled).length;
    const offList = features.filter((f) => !f.enabled).map((f) => f.label).slice(0, 8);
    governor?.recordDeterministic?.('control-status', 800);
    return {
      ok: true,
      matched: true,
      deterministic: true,
      action: 'status',
      verified: true,
      features,
      replyText: `当前共 ${features.length} 项可控功能：${onCount} 项开启、${features.length - onCount} 项关闭${offList.length ? `（已关示例：${offList.join('、')}）` : ''}。`,
      receipt: { at, action: 'status', onCount, total: features.length, verified: true },
    };
  }

  if (cmd.action === 'toggle') {
    const targetObj = resolveControlTarget(cmd.target, ctx.extraTargets || []) || (cmd.path ? { id: cmd.target, label: cmd.targetLabel || cmd.target, path: cmd.path } : null);
    if (!targetObj) {
      return { ok: false, matched: true, deterministic: true, action: 'toggle', error: `未找到功能：${cmd.target}`, replyText: `未找到可控制的功能「${cmd.target}」。` };
    }
    const before = ctx.readPath ? ctx.readPath(targetObj.path) : undefined;
    const res = await ctx.applyPatch?.({ [targetObj.path]: cmd.enabled === true });
    if (res?.ok === false) {
      return { ok: false, matched: true, deterministic: true, action: 'toggle', target: targetObj.id, targetLabel: targetObj.label, error: res.error || 'save-failed', replyText: `修改「${targetObj.label}」失败：${res.error || '未知错误'}` };
    }
    const after = ctx.readPath ? ctx.readPath(targetObj.path) : cmd.enabled === true;
    const verified = after === (cmd.enabled === true);
    governor?.recordDeterministic?.('control-toggle', 1200);
    return {
      ok: verified,
      matched: true,
      deterministic: true,
      action: 'toggle',
      target: targetObj.id,
      targetLabel: targetObj.label,
      path: targetObj.path,
      before,
      after,
      verified,
      replyText: verified
        ? `已${after ? '开启' : '关闭'}「${targetObj.label}」并已保存生效。`
        : `已尝试修改「${targetObj.label}」，但回读核验不一致（当前为 ${String(after)}）。`,
      receipt: { at, action: 'toggle', target: targetObj.id, path: targetObj.path, before, after, verified },
    };
  }

  if (cmd.action === 'set_param' || cmd.action === 'set_params') {
    const patch = cmd.action === 'set_params' ? { ...(cmd.params || {}) } : { [cmd.key]: cmd.value };
    const keys = Object.keys(patch);
    if (!keys.length) return { ok: false, matched: true, deterministic: true, action: cmd.action, error: '空参数' };
    const before = {};
    for (const k of keys) before[k] = ctx.readPath ? ctx.readPath(k) : undefined;
    const res = await ctx.applyPatch?.(patch);
    if (res?.ok === false) {
      return { ok: false, matched: true, deterministic: true, action: cmd.action, error: res.error || 'save-failed', replyText: `修改参数失败：${res.error || '未知错误'}` };
    }
    const after = {};
    let verified = true;
    for (const k of keys) {
      after[k] = ctx.readPath ? ctx.readPath(k) : patch[k];
      if (String(after[k]) !== String(patch[k])) verified = false;
    }
    governor?.recordDeterministic?.('control-param', 1400);
    const desc = cmd.action === 'set_params'
      ? `${cmd.targetLabel || '参数'}已设为 ${Object.values(patch).join(' – ')}`
      : `「${cmd.label || cmd.key}」已设为 ${String(cmd.value)}`;
    return {
      ok: verified,
      matched: true,
      deterministic: true,
      action: cmd.action,
      target: cmd.target || cmd.key,
      targetLabel: cmd.targetLabel || cmd.label || cmd.key,
      before,
      after,
      verified,
      replyText: verified ? `${desc}，已保存生效。` : `${desc}，但回读核验不一致。`,
      receipt: { at, action: cmd.action, before, after, verified },
    };
  }

  if (cmd.action === 'trigger') {
    if (typeof ctx.trigger !== 'function') {
      return { ok: false, matched: true, deterministic: true, action: 'trigger', target: cmd.target, replyText: '当前实例未接入该即时动作。' };
    }
    const result = await ctx.trigger(cmd.target);
    governor?.recordDeterministic?.(`trigger-${cmd.target}`, 1000);
    return {
      ok: result?.ok !== false,
      matched: true,
      deterministic: true,
      action: 'trigger',
      target: cmd.target,
      verified: result?.ok !== false,
      data: result,
      replyText: result?.summary || result?.text || `已完成「${cmd.target}」检查。`,
      receipt: { at, action: 'trigger', target: cmd.target, ok: result?.ok !== false },
    };
  }

  if (cmd.action === 'reminder_list') {
    const items = typeof ctx.listReminders === 'function' ? await ctx.listReminders() : [];
    governor?.recordDeterministic?.('reminder-list', 900);
    const lines = items.slice(0, 10).map((r, i) => `${i + 1}. ${r.title || r.text || r.goal}（${r.timeText || r.next || '待定'}）`);
    return {
      ok: true,
      matched: true,
      deterministic: true,
      action: 'reminder_list',
      verified: true,
      reminders: items,
      replyText: lines.length ? `当前有 ${items.length} 条有效提醒（全部投递至你的私人 QQ）：\n${lines.join('\n')}` : '当前没有待触发的提醒。',
      receipt: { at, action: 'reminder_list', count: items.length, verified: true },
    };
  }

  if (cmd.action === 'reminder_create') {
    if (typeof ctx.createReminder !== 'function') {
      return { ok: false, matched: true, deterministic: true, action: 'reminder_create', replyText: '当前实例未接入提醒创建能力。' };
    }
    const created = await ctx.createReminder({ dueAt: cmd.dueAt, text: cmd.text, recurrence: cmd.recurrence || null });
    governor?.recordDeterministic?.('reminder-create', 1500);
    const ok = created?.ok !== false;
    return {
      ok,
      matched: true,
      deterministic: true,
      action: 'reminder_create',
      verified: ok,
      reminder: created?.reminder || created?.item || null,
      replyText: ok
        ? `已设好私聊提醒「${cmd.text}」${created?.timeText ? `（${created.timeText}）` : ''}，到期会发到你的私人 QQ。`
        : `创建提醒失败：${created?.error || '未知错误'}`,
      receipt: { at, action: 'reminder_create', target: 'owner-private-qq', ok },
    };
  }

  if (cmd.action === 'reminder_cancel') {
    if (typeof ctx.cancelReminder !== 'function') {
      return { ok: false, matched: true, deterministic: true, action: 'reminder_cancel', replyText: '当前实例未接入提醒取消能力。' };
    }
    const res = await ctx.cancelReminder(cmd.query || cmd.id || '');
    governor?.recordDeterministic?.('reminder-cancel', 1000);
    return {
      ok: res?.ok !== false,
      matched: true,
      deterministic: true,
      action: 'reminder_cancel',
      verified: res?.ok !== false,
      replyText: res?.ok !== false
        ? `已取消提醒「${res?.title || cmd.query}」。`
        : `未找到或无法取消提醒「${cmd.query}」：${res?.error || '未匹配'}`,
      receipt: { at, action: 'reminder_cancel', ok: res?.ok !== false },
    };
  }

  return { ok: false, matched: false, deterministic: false };
}
