import { createSettingWorkspace, readSetting } from './workspace-setting.js';
import { quotaUsage } from './notification-usage.js';

export const quotaGrantReply = '已授权此 DSH 页面查看和管理每日打扰预算，最多 15 分钟。按本机自然日合计每日待办订阅、项目关注委托和可选关怀，待确认的投递也占用额度。设为 0 会暂停这些主动通知，不影响显式提醒和手动查询。授权结束后预算仍保留，解除限额不会清空用量。发送“撤销打扰预算”可收回管理权限。';
export const quotaRevokeReply = '已撤销桌面打扰预算管理权限。已保存的每日限额和用量仍保留。要解除限额，请重新授权后在桌面解除。';

const quota = {
  name: 'quota', field: 'limit', label: '打扰预算', title: '打扰预算',
  grantReply: quotaGrantReply, revokeReply: quotaRevokeReply, error: '无法核对每日打扰预算',
  valid: limit => Number.isInteger(limit) && limit >= 0 && limit <= 99,
  fields: limit => ({ limit }),
  value: row => row.limit,
  // A change in today's usage does not supersede the owner's saved limit.
  // Never submit an edit from yesterday's view against a new day's counts.
  viewEnd: at => new Date(at).setHours(24, 0, 0, 0),
  report: (db, account, session, at) => ({ usage: quotaUsage(db, account, session, at) }),
};

export function readPrivateQuota(db, account, session) {
  return readSetting(quota, db, account, session);
}

export function createQuotaWorkspace(options) {
  return createSettingWorkspace(quota, options);
}
