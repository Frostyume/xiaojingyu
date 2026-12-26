// 一键环境诊断与白名单安全自愈内核：
//   - runSystemDiagnostics: 检测 6 项关键运行健康指标（只读，零破坏）
//   - runSafeSelfHeal: 严格白名单安全动作，绝不杀外部进程、绝不删数据库或凭据文件。
import fs from 'node:fs';
import path from 'node:path';

export const SAFE_HEAL_ACTIONS = Object.freeze([
  Object.freeze({ id: 'ensure-state-dirs', label: '补齐运行目录', description: '确保 state / state/db / state/backups 等目录存在' }),
  Object.freeze({ id: 'cleanup-stale-tmp', label: '清理陈旧临时文件', description: '仅删除 state/ 下超过 24 小时的 *.tmp / *.bak.tmp 残余文件' }),
  Object.freeze({ id: 'migrate-config', label: '平滑补齐配置结构', description: '无损迁移并补齐缺失默认字段（不动已有凭据）' }),
  Object.freeze({ id: 'resync-schedules', label: '重排调度任务', description: '重新对齐生活管家与定时提醒调度队列' }),
  Object.freeze({ id: 'flush-mail-cache', label: '刷新邮件摘要缓存', description: '仅清空可重建的 state/mail-summary-cache.json' }),
]);

const ALLOWED_HEAL_SET = new Set(SAFE_HEAL_ACTIONS.map((a) => a.id));
const STALE_TMP_MS = 24 * 60 * 60 * 1000;

export function runSystemDiagnostics({
  root = process.cwd(),
  cfg = {},
  status = {},
  port = 0,
  dbHealth = null,
  mobileChannel = null,
} = {}) {
  const checkedAt = Date.now();
  const stateDir = path.join(root, 'state');
  const checks = [];
  const healable = new Set();

  // 1. console-port
  const portOk = Number.isInteger(Number(port)) && Number(port) > 0;
  checks.push({
    id: 'console-port',
    label: '控制台监听端口',
    level: portOk ? 'ok' : 'warn',
    detail: portOk ? `已监听本机回环端口 ${port}` : '端口尚未就绪或未传入',
  });

  // 2. sqlite-health
  const dbReady = Boolean(dbHealth?.ok ?? status?.storageReady);
  const dbDirExists = fs.existsSync(path.join(stateDir, 'db'));
  checks.push({
    id: 'sqlite-health',
    label: 'SQLite 数据库健康',
    level: dbReady ? 'ok' : 'error',
    detail: dbReady
      ? `正常${dbHealth?.wal ? '（WAL 模式）' : ''}`
      : (dbHealth?.error ? `异常：${String(dbHealth.error).slice(0, 80)}` : '存储尚未就绪'),
  });
  if (!dbDirExists) healable.add('ensure-state-dirs');

  // 3. llm-reachability
  const hasDsh = Boolean(status?.dshReady);
  const hasProviders = Array.isArray(cfg?.providers) && cfg.providers.some((p) => p && p.baseUrl);
  checks.push({
    id: 'llm-reachability',
    label: '大模型引擎连通性',
    level: hasDsh || hasProviders ? 'ok' : 'warn',
    detail: hasDsh
      ? 'DSH 思考引擎已就绪'
      : (hasProviders ? `已配置 ${cfg.providers.length} 个模型提供方（待启动/探测）` : '未检测到可用模型，可先用免配置预览模式体验'),
  });

  // 4. qq-gateway
  const qqConnected = Boolean(status?.snowluma?.connected);
  checks.push({
    id: 'qq-gateway',
    label: 'QQ 网关（SnowLuma）',
    level: qqConnected ? 'ok' : 'info',
    detail: qqConnected ? '已连接' : '未连接（仅使用桌面端/手机轻量通道时可忽略）',
  });

  // 5. life-monitors
  const life = cfg?.simulation?.lifeButler || {};
  const modules = life?.modules || {};
  const enabledMods = Object.entries(modules).filter(([, m]) => m && m.enabled === true).map(([k]) => k);
  checks.push({
    id: 'life-monitors',
    label: '生活管家监控模块',
    level: life.enabled === true ? (enabledMods.length ? 'ok' : 'info') : 'info',
    detail: life.enabled === true
      ? (enabledMods.length ? `已启用 ${enabledMods.length} 个模块：${enabledMods.join('、')}` : '总闸已开，尚未启用子模块')
      : '默认关闭（可通过雷达包一键启用）',
  });
  if (life.enabled === true) healable.add('resync-schedules');

  // 6. mobile-channel
  const mc = mobileChannel || {};
  checks.push({
    id: 'mobile-channel',
    label: '轻量手机推送通道',
    level: mc.enabled && mc.outboundArmed && !mc.dryRun ? 'ok' : 'info',
    detail: mc.enabled
      ? (mc.dryRun !== false || !mc.outboundArmed ? '已配置（处于干跑安全锁状态）' : `已武装（${mc.provider || 'feishu'}）`)
      : '未启用（可选飞书 Webhook / Telegram Bot）',
  });

  // 检查陈旧 tmp 残余
  try {
    if (fs.existsSync(stateDir)) {
      const nowMs = Date.now();
      const stale = fs.readdirSync(stateDir).some((name) => {
        if (!/\.tmp$/i.test(name)) return false;
        try { return nowMs - fs.statSync(path.join(stateDir, name)).mtimeMs > STALE_TMP_MS; } catch { return false; }
      });
      if (stale) healable.add('cleanup-stale-tmp');
    } else {
      healable.add('ensure-state-dirs');
    }
  } catch { /* ignore */ }

  if (fs.existsSync(path.join(stateDir, 'mail-summary-cache.json'))) {
    healable.add('flush-mail-cache');
  }
  healable.add('migrate-config');

  const hasError = checks.some((c) => c.level === 'error');
  return {
    ok: !hasError,
    checkedAt,
    checks,
    healableActions: SAFE_HEAL_ACTIONS.filter((a) => healable.has(a.id)),
  };
}

export async function runSafeSelfHeal({
  root = process.cwd(),
  action = '',
  resyncSchedules = null,
  migrateConfig = null,
} = {}) {
  const act = String(action || '').trim();
  if (!ALLOWED_HEAL_SET.has(act)) {
    return { ok: false, code: 'heal-action-denied', error: `不支持或不安全的自愈动作：${act}` };
  }
  const stateDir = path.join(root, 'state');

  if (act === 'ensure-state-dirs') {
    const dirs = [stateDir, path.join(stateDir, 'db'), path.join(stateDir, 'backups')];
    for (const d of dirs) fs.mkdirSync(d, { recursive: true });
    return { ok: true, action: act, message: '已确认运行目录结构完好。' };
  }

  if (act === 'cleanup-stale-tmp') {
    let removed = 0;
    const nowMs = Date.now();
    if (fs.existsSync(stateDir)) {
      for (const name of fs.readdirSync(stateDir)) {
        // 严格只删超过 24 小时的 *.tmp 残余，绝不碰数据库或凭据
        if (!/\.tmp$/i.test(name) || /(?:secret|token|key|sqlite|db|config)/i.test(name)) continue;
        const full = path.join(stateDir, name);
        try {
          const st = fs.lstatSync(full);
          if (st.isFile() && !st.isSymbolicLink() && nowMs - st.mtimeMs > STALE_TMP_MS) {
            fs.unlinkSync(full);
            removed += 1;
          }
        } catch { /* ignore */ }
      }
    }
    return { ok: true, action: act, removed, message: `已清理 ${removed} 个超过 24 小时的临时残余文件。` };
  }

  if (act === 'migrate-config') {
    if (typeof migrateConfig !== 'function') {
      return { ok: false, action: act, error: '当前宿主未接入平滑迁移回调' };
    }
    const res = await migrateConfig();
    return { ok: res?.ok !== false, action: act, ...res, message: res?.message || '配置结构已检查/平滑补齐。' };
  }

  if (act === 'resync-schedules') {
    if (typeof resyncSchedules !== 'function') {
      return { ok: false, action: act, error: '当前宿主未接入调度重排回调' };
    }
    await resyncSchedules();
    return { ok: true, action: act, message: '已重新对齐调度任务队列。' };
  }

  if (act === 'flush-mail-cache') {
    const cacheFile = path.join(stateDir, 'mail-summary-cache.json');
    let cleared = false;
    if (fs.existsSync(cacheFile)) {
      try { fs.unlinkSync(cacheFile); cleared = true; } catch (err) {
        return { ok: false, action: act, error: String(err?.message || err) };
      }
    }
    return { ok: true, action: act, cleared, message: cleared ? '已清空邮件摘要缓存，下次巡检将重新生成。' : '邮件摘要缓存本就为空。' };
  }

  return { ok: false, action: act, error: '未处理的动作' };
}
