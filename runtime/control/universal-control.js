// 双端万能控制平面（0-Token 确定性自然语言解析器 + 配置持久化回读校验执行器）。
// 严格区分询问句与祈使修改句：询问句绝不误改任何配置（仅允许只读 list_get 查询）。
// 公仓统一使用 simulation.* 方言（零 socialV2）。

const QUESTION_RE = /(?:吗[？?！!。]*$|[？?]$|^(?:请问|帮我看看|查一下|查看)?(?:现在|目前|当前)?(?:有哪些|哪些|有没有|是不是|开了吗|关了吗|启用了吗|停用了吗|状态|多少|统计|情况))/u;
const STATUS_ONLY_RE = /^(?:查看|查询|看看|检查|查一下|汇报)?(?:一下)?(?:现在|目前|当前)?(?:所有|全部)?(?:功能)?(?:开关|配置|设置)(?:状态|列表|情况)?[。！!]*$/u;
const TOKEN_STATS_RE = /^(?:查看|查询|看看|统计|汇报)?(?:一下)?(?:省\s*token|token\s*调控|token\s*统计|节省\s*token)(?:统计|情况|数据|状态)?[。！!]*$/iu;

const OFF_LEAD_RE = /^(?:请)?(?:帮我)?(?:关闭|关掉|关上|停用|禁用|暂停|取消开启|关了)\s*(.+?)(?:功能|开关|更新|通知)?[。！!]*$/u;
const OFF_TAIL_RE = /^(?:请)?(?:帮我)?把\s*(.+?)\s*(?:关闭|关掉|关上|停用|禁用|暂停|关了)[。！!]*$/u;
const ON_LEAD_RE = /^(?:请)?(?:帮我)?(?:打开|开启|启用|恢复|开一下|打开一下)\s*(.+?)(?:功能|开关|更新|通知)?[。！!]*$/u;
const ON_TAIL_RE = /^(?:请)?(?:帮我)?把\s*(.+?)\s*(?:打开|开启|启用|恢复|开了)[。！!]*$/u;

const TRIGGER_PATTERNS = Object.freeze([
  { target: 'github_discover_repos', re: /^(?:同步|发现|扫描|列一下|列出|拉取)(?:一下)?(?:我的)?\s*github\s*(?:主力|主要|可访问)?仓库(?:列表)?[。！!？?]*$/iu },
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
  { id: 'mailSummarizeBody', label: '邮件正文总结', path: 'simulation.lifeButler.modules.mailDigest.summarizeBody', aliases: ['邮件正文总结', '邮件内容总结', '邮件摘要总结', 'mailSummarizeBody'] },
  { id: 'mailImportantOnly', label: '只看重要邮件', path: 'simulation.lifeButler.modules.mailDigest.importantOnly', aliases: ['只看重要邮件', '仅重要邮件', 'mailImportantOnly'] },
  { id: 'calendarMorning', label: '日历晨报', path: 'simulation.lifeButler.modules.calendarMorning.enabled', aliases: ['日历晨报', '日程晨报', '晨报', '飞书日历晨报', 'calendarMorning'] },
  { id: 'calendarEventReminder', label: '日程提前提醒', path: 'simulation.lifeButler.modules.calendarMorning.eventReminderEnabled', aliases: ['日程提前提醒', '日程提醒', '飞书日程提醒', '会议提前提醒', 'eventReminder'] },
  { id: 'calendarChangeAlert', label: '日程变更提醒', path: 'simulation.lifeButler.modules.calendarMorning.changeAlertEnabled', aliases: ['日程变更提醒', '日程变动提醒', 'changeAlert'] },
  { id: 'github', label: 'GitHub 监控', path: 'simulation.lifeButler.modules.github.enabled', aliases: ['github监控', '仓库监控', 'github', '仓库汇报'] },
  { id: 'githubAutoSync', label: 'GitHub 自动发现仓库', path: 'simulation.lifeButler.modules.github.autoSyncRepos', aliases: ['github自动发现仓库', 'github自动同步仓库', '自动同步仓库', 'githubAutoSync'] },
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

export const LIST_PARAM_RULES = Object.freeze([
  {
    id: 'paper.keywords',
    key: 'simulation.lifeButler.modules.paper.keywords',
    label: '论文兴趣关键词',
    aliases: ['论文兴趣', '论文关键词', '研究兴趣', '研究关键词', 'paperKeywords'],
    maxItems: 20,
    maxItemLen: 60,
  },
  {
    id: 'paper.topics',
    key: 'simulation.lifeButler.modules.paper.topics',
    label: '论文研究方向',
    aliases: ['论文主题', '论文方向', '研究方向', 'paperTopics'],
    maxItems: 12,
    maxItemLen: 40,
  },
  {
    id: 'github.repos',
    key: 'simulation.lifeButler.modules.github.repos',
    label: 'GitHub 监控仓库',
    aliases: ['github监控仓库', '监控的仓库', '监控仓库', '仓库监控', '仓库列表', 'githubRepos'],
    maxItems: 30,
    maxItemLen: 140,
    itemRe: /^(?!\.\.?(?:\/|$))(?!.*\/\.\.?$)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
    invalidHint: '仓库名格式应为 owner/repo',
  },
  {
    id: 'github.excludeOwners',
    key: 'simulation.lifeButler.modules.github.excludeOwners',
    label: 'GitHub 排除组织',
    aliases: ['github排除组织', '排除组织', 'excludeOwners'],
    maxItems: 20,
    maxItemLen: 60,
  },
  {
    id: 'githubDiscover.topics',
    key: 'simulation.lifeButler.modules.githubDiscover.topics',
    label: '开源发现主题',
    aliases: ['开源发现主题', 'github发现主题', 'discoverTopics'],
    maxItems: 8,
    maxItemLen: 40,
  },
  {
    id: 'githubDiscover.languages',
    key: 'simulation.lifeButler.modules.githubDiscover.languages',
    label: '开源发现语言',
    aliases: ['开源发现语言', 'github发现语言', 'discoverLanguages'],
    maxItems: 6,
    maxItemLen: 30,
  },
  {
    id: 'githubDiscover.keywords',
    key: 'simulation.lifeButler.modules.githubDiscover.keywords',
    label: '开源发现关键词',
    aliases: ['开源发现关键词', 'github发现关键词', 'discoverKeywords'],
    maxItems: 8,
    maxItemLen: 40,
  },
  {
    id: 'mailDigest.keywords',
    key: 'simulation.lifeButler.modules.mailDigest.keywords',
    label: '重要邮件关键词',
    aliases: ['重要邮件关键词', '邮件关键词', 'mailKeywords'],
    maxItems: 12,
    maxItemLen: 40,
  },
]);

export const PARAM_RULES = Object.freeze([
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
    key: 'simulation.lifeButler.modules.paper.windowDays',
    label: '论文窗口天数',
    kind: 'int',
    min: 1,
    max: 30,
    re: /^(?:请)?(?:把\s*)?(?:论文窗口天数|论文时间范围|论文窗口)(?:改成|改到|调整为|设置为|设为)\s*(-?\d{1,3})\s*(?:天)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.paper.source',
    label: '论文数据源',
    kind: 'enum',
    options: ['openalex', 'arxiv'],
    re: /^(?:请)?(?:把\s*)?(?:论文数据源|论文来源)(?:改成|改到|调整为|设置为|切换为|切到|设为)\s*(openalex|arxiv)[。！!]*$/iu,
  },
  {
    key: 'simulation.lifeButler.modules.mailDigest.maxPerAccount',
    label: '每邮箱摘要上限',
    kind: 'int',
    min: 1,
    max: 20,
    re: /^(?:请)?(?:把\s*)?(?:每邮箱摘要上限|邮件提醒上限)(?:改成|改到|调整为|设置为|设为)\s*(-?\d{1,3})\s*(?:封|条)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.githubDiscover.minStars',
    label: '开源发现最低星数',
    kind: 'int',
    min: 0,
    max: 100000,
    re: /^(?:请)?(?:把\s*)?(?:开源发现最低星数|github发现最低星数)(?:改成|改到|调整为|设置为|设为)\s*(-?\d{1,7})\s*(?:星|stars?)?[。！!]*$/iu,
  },
  {
    key: 'curiosityLoop.maxAsksPerDay',
    label: '每天主动追问上限',
    kind: 'int',
    min: 0,
    max: 20,
    re: /^(?:请)?(?:把\s*)?(?:每天主动追问上限|主动追问上限)(?:改成|改到|调整为|设置为|设为)\s*(-?\d{1,3})\s*(?:次|条)?[。！!]*$/u,
  },
  {
    key: 'curiosityLoop.minGapMinutes',
    label: '主动追问间隔（分钟）',
    kind: 'int',
    min: 5,
    max: 1440,
    re: /^(?:请)?(?:把\s*)?(?:主动追问间隔)(?:改成|改到|调整为|设置为|设为)\s*(-?\d{1,5})\s*(?:分钟)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.calendarMorning.reminderLeadMinutes',
    label: '日程提前提醒分钟数',
    kind: 'int',
    min: 5,
    max: 180,
    re: /^(?:请)?(?:把\s*)?(?:日程|会议|飞书日程)(?:提前)?\s*(-?\d{1,3})\s*分钟(?:提醒)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.calendarMorning.reminderLeadMinutes',
    label: '日程提前提醒分钟数',
    kind: 'int',
    min: 5,
    max: 180,
    re: /^(?:请)?(?:把\s*)?(?:日程提前提醒|日程提醒提前量)(?:改成|改到|调整为|设置为|设为)\s*(-?\d{1,3})\s*(?:分钟)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.mailDigest.watchIntervalMinutes',
    label: '邮件检查间隔（分钟）',
    kind: 'int',
    min: 2,
    max: 120,
    re: /^(?:请)?(?:把\s*)?(?:邮件|邮箱)(?:检查|轮询|监听)?间隔\s*(?:改成|改到|调整为|设置为|设为)\s*(-?\d{1,3})\s*(?:分钟)?[。！!]*$/u,
  },
  {
    key: 'simulation.lifeButler.modules.github.watchIntervalMinutes',
    label: 'GitHub 检查间隔（分钟）',
    kind: 'int',
    min: 5,
    max: 240,
    re: /^(?:请)?(?:把\s*)?(?:github|仓库)(?:检查|轮询|监听)?间隔\s*(?:改成|改到|调整为|设置为|设为)\s*(-?\d{1,3})\s*(?:分钟)?[。！!]*$/iu,
  },
]);

const QUIET_RANGE_RE = /^(?:请)?(?:把\s*)?(?:夜间静默|静默时段|免打扰)(?:时间|时段)?\s*(?:改成|改到|调整为|设置为|设为)\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?\s*(?:到|至|-|~|—)\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2}|半)?[。！!]*$/u;

export const CONTROL_EXAMPLES = Object.freeze([
  '关闭个性签名更新',
  '把论文兴趣加上 chiplet 和 agentic workflow',
  '查看我的论文兴趣',
  '添加仓库监控 owner/repo',
  '同步我的 GitHub 仓库列表',
  '把论文推送改到 10:00',
  '论文数据源改成 arxiv',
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

export function splitListItems(input) {
  const parts = Array.isArray(input)
    ? input.flatMap((x) => String(x ?? '').split(/[、，,；;]/u))
    : String(input ?? '').split(/[、，,；;]|(?:\s+(?:和|以及|&)\s+)|(?:和|以及|&)/u);
  const out = [];
  const seen = new Set();
  for (const raw of parts) {
    const cleaned = String(raw ?? '')
      .trim()
      .replace(/^[「『"']+|["'』」]+$/gu, '')
      .replace(/[。！!]+$/gu, '')
      .trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

export function resolveListParamRule(rawName) {
  const needle = normalizeAlias(rawName);
  if (!needle) return null;
  for (const r of LIST_PARAM_RULES) {
    if (normalizeAlias(r.id) === needle || normalizeAlias(r.key) === needle || normalizeAlias(r.label) === needle) return r;
    if (Array.isArray(r.aliases) && r.aliases.some((a) => normalizeAlias(a) === needle)) return r;
  }
  return null;
}

export function validateListItemsForRule(rule, items) {
  const clean = splitListItems(items);
  const invalid = [];
  const valid = [];
  for (const item of clean) {
    if (rule.maxItemLen && item.length > rule.maxItemLen) {
      invalid.push(`${item.slice(0, 24)}…（超过 ${rule.maxItemLen} 字）`);
      continue;
    }
    if (rule.itemRe && !rule.itemRe.test(item)) {
      invalid.push(item);
      continue;
    }
    valid.push(item);
  }
  return { valid, invalid };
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

function parseListCommand(raw) {
  // 1. 只读查询（即使以 ？ 结尾或含 有哪些/是什么 也允许执行只读 list_get）
  const getLead = /^(?:请)?(?:帮我)?(?:查看|看看|查一下|列出|显示)(?:一下)?(?:我的|当前)?(.+?)[。！!？?]*$/u.exec(raw);
  if (getLead) {
    const rule = resolveListParamRule(getLead[1].replace(/(?:列表|有哪些)$/u, ''));
    if (rule) return { matched: true, action: 'list_get', target: rule.id, key: rule.key, label: rule.label, readOnly: true };
  }
  const getTail = /^(?:我的|当前)?(.+?)(?:有哪些|有什么|是什么|列表是什么|列表)[？?。！!]*$/u.exec(raw);
  if (getTail) {
    const rule = resolveListParamRule(getTail[1]);
    if (rule) return { matched: true, action: 'list_get', target: rule.id, key: rule.key, label: rule.label, readOnly: true };
  }

  // 疑问句绝不允许进入增/删/改
  if (isInterrogative(raw)) return null;

  // 2. 专门仓库监控快捷口语（添加仓库监控 owner/repo / 取消监控仓库 owner/repo）
  const repoAdd = /^(?:请)?(?:帮我)?(?:添加|新增|加上|加入)(?:仓库监控|监控仓库)\s+(.+?)[。！!]*$/u.exec(raw);
  if (repoAdd) {
    const rule = resolveListParamRule('github.repos');
    return { matched: true, action: 'list_add', target: rule.id, key: rule.key, label: rule.label, items: splitListItems(repoAdd[1]) };
  }
  const repoRemove = /^(?:请)?(?:帮我)?(?:取消监控仓库|移除仓库监控|取消仓库监控|删除仓库监控|去掉仓库监控|移除监控仓库|删掉监控仓库)\s+(.+?)[。！!]*$/u.exec(raw);
  if (repoRemove) {
    const rule = resolveListParamRule('github.repos');
    return { matched: true, action: 'list_remove', target: rule.id, key: rule.key, label: rule.label, items: splitListItems(repoRemove[1]) };
  }

  // 3. 通用列表增 / 删 / 设
  const addBa = /^(?:请)?(?:帮我)?把\s*(.+?)\s*(?:加上|添加|加入|新增|追加)\s+(.+?)[。！!]*$/u.exec(raw)
    || /^(?:请)?(?:帮我)?把\s*(.+?)\s*(?:加上|添加|加入|新增|追加)([^。！!\s].*?)[。！!]*$/u.exec(raw);
  if (addBa) {
    const rule = resolveListParamRule(addBa[1]);
    if (rule) return { matched: true, action: 'list_add', target: rule.id, key: rule.key, label: rule.label, items: splitListItems(addBa[2]) };
  }
  const addFrom = /^(?:请)?(?:帮我)?(?:往|给|在)\s*(.+?)\s*(?:里|中)?(?:加上|添加|加入|新增|追加)\s*(.+?)[。！!]*$/u.exec(raw);
  if (addFrom) {
    const rule = resolveListParamRule(addFrom[1]);
    if (rule) return { matched: true, action: 'list_add', target: rule.id, key: rule.key, label: rule.label, items: splitListItems(addFrom[2]) };
  }
  const addLead = /^(?:请)?(?:帮我)?(.+?)\s*(?:加上|添加|加入|新增|追加)\s*(.+?)[。！!]*$/u.exec(raw);
  if (addLead) {
    const rule = resolveListParamRule(addLead[1]);
    if (rule) return { matched: true, action: 'list_add', target: rule.id, key: rule.key, label: rule.label, items: splitListItems(addLead[2]) };
  }

  const rmFrom = /^(?:请)?(?:帮我)?从\s*(.+?)\s*(?:里|中)?(?:去掉|删掉|删除|移除|取消)\s*(.+?)[。！!]*$/u.exec(raw);
  if (rmFrom) {
    const rule = resolveListParamRule(rmFrom[1]);
    if (rule) return { matched: true, action: 'list_remove', target: rule.id, key: rule.key, label: rule.label, items: splitListItems(rmFrom[2]) };
  }
  const rmBa = /^(?:请)?(?:帮我)?(?:把\s*)?(.+?)\s*(?:删掉|删除|去掉|移除)\s*(.+?)[。！!]*$/u.exec(raw);
  if (rmBa) {
    const rule = resolveListParamRule(rmBa[1]);
    if (rule) return { matched: true, action: 'list_remove', target: rule.id, key: rule.key, label: rule.label, items: splitListItems(rmBa[2]) };
  }

  const setMatch = /^(?:请)?(?:帮我)?(?:把\s*)?(.+?)\s*(?:改成|改为|调整为|设置为|设为|替换成|替换为)\s*(.+?)[。！!]*$/u.exec(raw);
  if (setMatch) {
    const rule = resolveListParamRule(setMatch[1]);
    if (rule) return { matched: true, action: 'list_set', target: rule.id, key: rule.key, label: rule.label, items: splitListItems(setMatch[2]) };
  }

  return null;
}

export function parseUniversalOwnerCommand(text, { extraTargets = [], nowMs = Date.now() } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 240) return { matched: false };

  // 1. 状态与统计查询（只读，绝不改配置）
  if (STATUS_ONLY_RE.test(raw)) return { matched: true, action: 'status', readOnly: true };
  if (TOKEN_STATS_RE.test(raw)) return { matched: true, action: 'token_stats', readOnly: true };

  // 2. 列表只读查询与增删改（list_get 允许疑问句；增删改严禁匹配疑问句）
  const listCmd = parseListCommand(raw);
  if (listCmd) return listCmd;

  // 3. 询问句严格拦截（绝不误改任何配置）
  if (isInterrogative(raw)) {
    return { matched: false, reason: 'interrogative' };
  }

  // 4. 即时触发/只读数据源查询
  for (const p of TRIGGER_PATTERNS) {
    if (p.re.test(raw)) return { matched: true, action: 'trigger', target: p.target, readOnly: true };
  }

  // 5. 提醒查询 / 取消 / 创建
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

  // 6. 夜间静默区间参数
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

  // 7. 单字段高级参数修改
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
    if (rule.kind === 'enum') {
      const val = String(m[1] ?? '').trim().toLowerCase();
      if (!rule.options.includes(val)) {
        return { matched: true, action: 'error', error: `${rule.label} 只能是 ${rule.options.join(' / ')}` };
      }
      return { matched: true, action: 'set_param', key: rule.key, label: rule.label, value: val };
    }
  }

  // 8. 功能开关（开 / 关）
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
  if (LIST_PARAM_RULES.some((r) => r.key === k)) return true;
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

  if (cmd.action === 'list_get' || cmd.action === 'list_add' || cmd.action === 'list_remove' || cmd.action === 'list_set') {
    const rule = resolveListParamRule(cmd.key || cmd.target || '');
    if (!rule) {
      return { ok: false, matched: true, deterministic: true, action: cmd.action, error: `未知列表配置项：${cmd.key || cmd.target}`, replyText: `未找到可控制的列表配置「${cmd.key || cmd.target}」。` };
    }
    const rawCurrent = ctx.readPath ? ctx.readPath(rule.key) : [];
    const current = splitListItems(Array.isArray(rawCurrent) ? rawCurrent : []);
    if (cmd.action === 'list_get') {
      governor?.recordDeterministic?.('control-list-get', 600);
      return {
        ok: true,
        matched: true,
        deterministic: true,
        action: 'list_get',
        target: rule.id,
        key: rule.key,
        label: rule.label,
        items: current,
        verified: true,
        replyText: current.length
          ? `当前「${rule.label}」（${current.length}/${rule.maxItems}）：${current.join('、')}`
          : `当前「${rule.label}」还是空的。`,
        receipt: { at, action: 'list_get', key: rule.key, count: current.length, verified: true },
      };
    }

    const inputItems = Array.isArray(cmd.items) ? cmd.items : splitListItems(cmd.value);
    if (!inputItems.length) {
      return { ok: false, matched: true, deterministic: true, action: cmd.action, target: rule.id, error: '未提供列表项', replyText: `请告诉我要操作的「${rule.label}」内容。` };
    }

    let next = current.slice();
    let changed = [];
    if (cmd.action === 'list_add' || cmd.action === 'list_set') {
      const { valid, invalid } = validateListItemsForRule(rule, inputItems);
      if (invalid.length > 0) {
        return {
          ok: false,
          matched: true,
          deterministic: true,
          action: cmd.action,
          target: rule.id,
          error: `非法条目：${invalid.join('、')}`,
          replyText: `有条目不太对，没有改动「${rule.label}」：${invalid.join('、')}${rule.invalidHint ? `（${rule.invalidHint}）` : ''}`,
        };
      }
      if (cmd.action === 'list_add') {
        const seen = new Set(current.map((x) => x.toLowerCase()));
        for (const item of valid) {
          if (seen.has(item.toLowerCase())) continue;
          if (next.length >= rule.maxItems) break;
          seen.add(item.toLowerCase());
          next.push(item);
          changed.push(item);
        }
      } else {
        if (valid.length > rule.maxItems) {
          return {
            ok: false,
            matched: true,
            deterministic: true,
            action: cmd.action,
            target: rule.id,
            error: `超出上限 ${rule.maxItems}`,
            replyText: `「${rule.label}」最多保留 ${rule.maxItems} 项，这次给了 ${valid.length} 项。`,
          };
        }
        next = valid;
        changed = valid;
      }
    } else {
      const rmSet = new Set(splitListItems(inputItems).map((x) => x.toLowerCase()));
      const kept = [];
      for (const item of current) {
        if (rmSet.has(item.toLowerCase())) changed.push(item);
        else kept.push(item);
      }
      next = kept;
    }

    const res = await ctx.applyPatch?.({ [rule.key]: next });
    if (res?.ok === false) {
      return { ok: false, matched: true, deterministic: true, action: cmd.action, target: rule.id, error: res.error || 'save-failed', replyText: `修改「${rule.label}」失败：${res.error || '未知错误'}` };
    }
    const afterRaw = ctx.readPath ? ctx.readPath(rule.key) : next;
    const after = Array.isArray(afterRaw) ? afterRaw.map(String) : [];
    const verified = after.length === next.length && after.every((x, i) => x === next[i]);
    governor?.recordDeterministic?.(`control-${cmd.action}`, 1200);
    const verb = cmd.action === 'list_add'
      ? (changed.length ? `已加入 ${changed.join('、')}` : '已在列表里，未重复添加')
      : cmd.action === 'list_remove'
        ? (changed.length ? `已移除 ${changed.join('、')}` : '没有找到匹配项，列表保持不变')
        : `已替换为 ${next.join('、')}`;
    return {
      ok: verified,
      matched: true,
      deterministic: true,
      action: cmd.action,
      target: rule.id,
      key: rule.key,
      label: rule.label,
      before: current,
      after,
      items: after,
      changed,
      verified,
      replyText: verified
        ? `好呀，「${rule.label}」${verb}（当前 ${after.length}/${rule.maxItems}：${after.length ? after.join('、') : '空'}）。`
        : `尝试更新「${rule.label}」，但回读核验不太一致。`,
      receipt: { at, action: cmd.action, key: rule.key, before: current, after, verified },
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
        ? `好呀，已经帮你${after ? '打开' : '关掉'}「${targetObj.label}」并存好生效啦。`
        : `我尝试改「${targetObj.label}」了，但回读核验不太一致（现在是 ${String(after)}）。`,
      receipt: { at, action: 'toggle', target: targetObj.id, path: targetObj.path, before, after, verified },
    };
  }

  if (cmd.action === 'set_param' || cmd.action === 'set_params') {
    const patch = cmd.action === 'set_params' ? { ...(cmd.params || {}) } : { [cmd.key]: cmd.value };
    const keys = Object.keys(patch);
    if (!keys.length) return { ok: false, matched: true, deterministic: true, action: cmd.action, error: '空参数' };
    for (const k of keys) {
      const rule = PARAM_RULES.find((r) => r.key === k);
      if (rule?.kind === 'enum') {
        const val = String(patch[k] ?? '').trim().toLowerCase();
        if (!rule.options.includes(val)) {
          return { ok: false, matched: true, deterministic: true, action: cmd.action, error: `${rule.label} 只能是 ${rule.options.join(' / ')}`, replyText: `参数无效：${rule.label} 只能是 ${rule.options.join(' / ')}` };
        }
        patch[k] = val;
      } else if (rule?.kind === 'int') {
        const val = Number(patch[k]);
        if (!Number.isInteger(val) || val < rule.min || val > rule.max) {
          return { ok: false, matched: true, deterministic: true, action: cmd.action, error: `${rule.label} 必须是 ${rule.min}–${rule.max} 的整数`, replyText: `参数无效：${rule.label} 必须是 ${rule.min}–${rule.max} 的整数` };
        }
        patch[k] = val;
      }
    }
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
      : `「${cmd.label || cmd.key}」已设为 ${String(patch[keys[0]])}`;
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
      replyText: verified ? `好呀，${desc}，已经存好生效啦。` : `${desc}，不过回读核验好像不太一致。`,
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
        ? `好呀，帮你记下私聊提醒「${cmd.text}」${created?.timeText ? `（${created.timeText}）` : ''}，到点会私聊叫你。`
        : `创建提醒没成功：${created?.error || '未知错误'}`,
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
        ? `好，提醒「${res?.title || cmd.query}」已经取消啦。`
        : `没找到或暂时取消不了提醒「${cmd.query}」：${res?.error || '未匹配'}`,
      receipt: { at, action: 'reminder_cancel', ok: res?.ok !== false },
    };
  }

  return { ok: false, matched: false, deterministic: false };
}
