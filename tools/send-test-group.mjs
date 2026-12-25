// 向指定名称的 QQ 群发送一条测试消息（从桥接侧主动发送，验证 群聊 方向）。
// 用法：node tools/send-test-group.mjs <群名关键词> [消息内容] [--yes] [--allow-test-group]
// 安全门禁：
//   - 默认只做预演（不发）；
//   - 即使传 --yes，仍必须满足：① config.json 的 allow.groups 非空；② 目标群 ID 严格在 allow.groups 白名单内；
//     ③ 显式传入 --allow-test-group 或环境变量 QQ_BRIDGE_ALLOW_TEST_GROUP_SEND=1。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient, text } from '@snowluma/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'config.json'), 'utf8'));
const { wsUrl, accessToken } = cfg.snowluma ?? {};
const allowGroups = Array.isArray(cfg.allow?.groups)
  ? cfg.allow.groups.map((id) => String(id).trim()).filter(Boolean)
  : [];
const allowGroupSet = new Set(allowGroups);

const argv = process.argv.slice(2);
const confirmed = argv.includes('--yes');
const safeTestFlag = argv.includes('--allow-test-group') || process.env.QQ_BRIDGE_ALLOW_TEST_GROUP_SEND === '1';
const positional = argv.filter((a) => a !== '--yes' && a !== '--allow-test-group');
if (!positional[0]) {
  console.error('用法：node tools/send-test-group.mjs <群名关键词> [消息内容] [--yes] [--allow-test-group]');
  console.error('  默认只预演（不发）；真实发送需同时满足 allow.groups 非空、目标群在白名单内、--yes 与 --allow-test-group（或 QQ_BRIDGE_ALLOW_TEST_GROUP_SEND=1）。');
  process.exit(1);
}
if (confirmed) {
  if (allowGroups.length === 0) {
    console.error('❌ 拒绝发送：config.json 的 allow.groups 为空（如 Alpha 纯私聊环境），严禁向任何真实群发送测试消息。');
    process.exit(1);
  }
  if (!safeTestFlag) {
    console.error('❌ 拒绝发送：缺少显式安全测试确认标记 --allow-test-group（或环境变量 QQ_BRIDGE_ALLOW_TEST_GROUP_SEND=1）。');
    process.exit(1);
  }
}
const keyword = positional[0];
const message = positional[1] ?? '【桥接测试】我是 DSH agent，通过 SnowLuma 桥接接入本群。收到请回复～';

const bot = new SnowLumaWebSocketClient({ url: wsUrl, accessToken: accessToken || undefined, reconnect: false });
const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('超时')), 10_000));

try {
  await Promise.race([bot.connect(), timeout]);
  console.log('✅ 已连接网关');

  const groups = await bot.raw('get_group_list', {});
  const list = Array.isArray(groups) ? groups : (groups?.data ?? []);
  console.log(`共 ${list.length} 个群：`, list.map((g) => `${g.group_id}(${g.group_name})`).join('、'));

  const target = list.find((g) => String(g.group_name ?? '').includes(keyword));
  if (!target) {
    console.error(`❌ 未找到名称包含「${keyword}」的群`);
    process.exit(1);
  }
  const targetId = String(target.group_id ?? '').trim();
  const inAllowlist = allowGroupSet.has(targetId);

  if (!confirmed) {
    console.log(`🔍 预演：将发送到群 ${target.group_id}（${target.group_name}）: ${message}`);
    console.log(inAllowlist
      ? '   白名单校验：在 allow.groups 内。未发送；确认无误后加 --yes --allow-test-group 重新执行。'
      : '   ⚠️ 白名单校验：不在 allow.groups 内（当前禁止实际发送）。');
  } else {
    if (!inAllowlist) {
      console.error(`❌ 拒绝发送：目标群 ${targetId} 不在 config.json 的 allow.groups 白名单内，严禁向非白名单群发测试消息。`);
      process.exit(1);
    }
    const result = await bot.sendGroupMessage(target.group_id, text(message));
    console.log(`✅ 已发送到群 ${target.group_id}（${target.group_name}）: ${message}`);
    console.log('  响应:', JSON.stringify(result));
  }
} catch (error) {
  console.error('❌ 发送失败:', error?.message ?? error);
  process.exit(1);
} finally {
  try { bot.close(); } catch {}
}
