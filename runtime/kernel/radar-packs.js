// 场景雷达包（research / developer / daily）：映射到真实配置开关，
// 只切换开关与温和默认值，绝不清空用户已有凭据、仓库、关键词或日历地址。

export const RADAR_PACKS = Object.freeze([
  Object.freeze({
    id: 'research',
    name: '科研雷达包',
    badge: '论文 · 仓库 · 邮件 · 日程',
    summary: '面向研究者与高校团队：每日论文精读推送、主力 GitHub 仓库监控、邮件摘要与日历晨报。',
    modules: Object.freeze(['paper', 'github', 'mailDigest', 'calendarBrief']),
    patch: Object.freeze({
      'simulation.lifeButler.enabled': true,
      'simulation.lifeButler.modules.paper.enabled': true,
      'simulation.lifeButler.modules.github.enabled': true,
      'simulation.lifeButler.modules.mailDigest.enabled': true,
      'simulation.lifeButler.modules.calendarMorning.enabled': true,
    }),
  }),
  Object.freeze({
    id: 'developer',
    name: '开发者雷达包',
    badge: '仓库 · 开源发现 · 邮件 · RSS',
    summary: '面向工程师与开源维护者：主力仓库动态、GitHub 兴趣发现、邮件提醒与 RSS 技术摘要。',
    modules: Object.freeze(['github', 'githubDiscover', 'mailDigest', 'rss']),
    patch: Object.freeze({
      'simulation.lifeButler.enabled': true,
      'simulation.lifeButler.modules.github.enabled': true,
      'simulation.lifeButler.modules.githubDiscover.enabled': true,
      'simulation.lifeButler.modules.mailDigest.enabled': true,
      'simulation.lifeButler.modules.rssDigest.enabled': true,
    }),
  }),
  Object.freeze({
    id: 'daily',
    name: '日常效率雷达包',
    badge: '邮件 · 日程 · 简报 · 周报',
    summary: '安静轻量的个人助理组合：邮件巡检、日历晨报、早晚生活简报与每周回顾。',
    modules: Object.freeze(['mailDigest', 'calendarBrief', 'dailyDigest', 'weeklyReview']),
    patch: Object.freeze({
      'simulation.lifeButler.enabled': true,
      'simulation.lifeButler.modules.mailDigest.enabled': true,
      'simulation.lifeButler.modules.calendarMorning.enabled': true,
      'simulation.lifeButler.digest.enabled': true,
      'simulation.lifeButler.modules.weeklyReview.enabled': true,
    }),
  }),
]);

function readPath(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted || '').split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setPath(obj, dotted, value) {
  const parts = String(dotted || '').split('.').filter(Boolean);
  if (!parts.length) return;
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

export function getRadarPack(packId) {
  const hit = RADAR_PACKS.find((p) => p.id === String(packId || '').trim());
  return hit ? { ...hit, modules: [...hit.modules], patch: { ...hit.patch } } : null;
}

export function listRadarPacks(cfg = {}) {
  return RADAR_PACKS.map((pack) => {
    const entries = Object.entries(pack.patch);
    const activeCount = entries.filter(([k, v]) => readPath(cfg, k) === v).length;
    return {
      id: pack.id,
      name: pack.name,
      badge: pack.badge,
      summary: pack.summary,
      modules: [...pack.modules],
      patchKeys: Object.keys(pack.patch),
      active: activeCount === entries.length,
      activeCount,
      totalCount: entries.length,
    };
  });
}

export function previewRadarPack(packId, cfg = {}) {
  const pack = getRadarPack(packId);
  if (!pack) return { ok: false, error: '未知的雷达包' };
  const changes = Object.entries(pack.patch).map(([key, nextValue]) => ({
    key,
    before: readPath(cfg, key),
    after: nextValue,
    changed: readPath(cfg, key) !== nextValue,
  }));
  return {
    ok: true,
    dryRun: true,
    packId: pack.id,
    name: pack.name,
    modules: pack.modules,
    changes,
    note: '仅开启所选雷达包对应开关，保留原有凭据、监控仓库与关键词不被清空。',
  };
}

export function applyRadarPackToObject(baseCfg, packId) {
  const pack = getRadarPack(packId);
  if (!pack) return { ok: false, error: '未知的雷达包' };
  const next = JSON.parse(JSON.stringify(baseCfg && typeof baseCfg === 'object' ? baseCfg : {}));
  for (const [k, v] of Object.entries(pack.patch)) {
    setPath(next, k, v);
  }
  return { ok: true, pack, config: next, appliedKeys: Object.keys(pack.patch) };
}
