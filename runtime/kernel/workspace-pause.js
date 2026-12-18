import { createSettingWorkspace, readSettingState } from './workspace-setting.js';

export const pauseGrantReply = '已授权此 DSH 页面查看、暂停或恢复主动通知，最多 15 分钟。暂停范围包括每日待办订阅、项目关注委托、可选关怀和生活管家的七类推送，不影响显式提醒和手动查询。授权结束后暂停状态仍保留，恢复后仍遵守原开关、静默时段和预算。发送“撤销主动通知”可收回管理权限。';
export const pauseRevokeReply = '已撤销桌面主动通知管理权限。暂停状态保持不变。要暂停或恢复主动通知，请重新授权。';

const pause = {
  name: 'pause', field: 'paused', label: '主动通知', title: '主动通知',
  grantReply: pauseGrantReply, revokeReply: pauseRevokeReply, error: '无法核对主动通知状态',
  // Keep the last actual resume, so a previous day's queued push can expire.
  retainClearTime: true,
  valid: paused => paused === true,
  fields: paused => ({ paused }),
  value: row => row.paused,
};

// Only verified absence of a pause permits a new proactive delivery.
// An unreadable rule must remain distinguishable from a deliberate pause.
export function readPauseState(db, account, session) {
  try {
    const { data: paused, updatedAt } = readSettingState(pause, db, account, session);
    return { paused, resumedAt: paused === null ? updatedAt : 0 };
  } catch { return undefined; }
}

export function readPrivatePause(db, account, session) {
  return readPauseState(db, account, session)?.paused;
}

export function createPauseWorkspace(options) {
  return createSettingWorkspace(pause, options);
}
