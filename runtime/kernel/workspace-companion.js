import { createSettingWorkspace, readSettingState } from './workspace-setting.js';

export const companionGrantReply = '已授权此 DSH 页面管理本人私聊中的主动搭话和自动追问，最多 15 分钟。可分别暂停或一起暂停。恢复后只按原规则运行，不会开启原已关闭的功能。授权结束后设置仍保留，发送“撤销陪伴”可收回管理权限。';
export const companionRevokeReply = '已撤销桌面陪伴管理权限。主动搭话和自动追问的设置保持不变。';

const companion = {
  name: 'companion', field: 'blocked', label: '陪伴', title: '陪伴',
  grantReply: companionGrantReply, revokeReply: companionRevokeReply, error: '无法核对陪伴状态',
  revisioned: true,
  valid: blocked => ['topic', 'followup', 'both'].includes(blocked),
  fields: blocked => ({ blocked }),
  value: row => row.blocked,
};

// Timers bind to the durable revision, never the page's short-lived view.
export function readCompanionState(db, account, session) {
  try {
    const { data: blocked, revision } = readSettingState(companion, db, account, session);
    return { blocked, revision };
  } catch { return undefined; }
}

export function readPrivateCompanion(db, account, session) {
  return readCompanionState(db, account, session)?.blocked;
}

export function createCompanionWorkspace(options) {
  return createSettingWorkspace(companion, options);
}
