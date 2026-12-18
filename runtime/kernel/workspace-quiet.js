import { createSettingWorkspace, readSetting } from './workspace-setting.js';

export const quietGrantReply = '已授权此 DSH 页面管理私人静默，最多 15 分钟。保存后只对每日待办订阅、项目关注委托和可选关怀增加静默时段，不影响显式提醒和手动查询。授权结束后规则仍保留，清除后仍遵守原静默设置。发送“撤销静默”可收回管理权限。';
export const quietRevokeReply = '已撤销桌面私人静默管理权限。已保存的规则仍然生效。要清除规则，请重新授权后在桌面清除。';

const clock = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
function validRule(rule) {
  return rule && typeof rule === 'object' && !Array.isArray(rule) &&
    Object.keys(rule).sort().join(',') === 'end,start' && clock(rule.start) && clock(rule.end);
}

const times = ({ start, end }) => ({ start, end });
const quiet = {
  name: 'quiet', field: 'rule', label: '静默', title: '私人静默',
  grantReply: quietGrantReply, revokeReply: quietRevokeReply, error: '无法核对私人静默规则',
  valid: validRule, fields: times, value: times,
};

export function readPrivateQuiet(db, account, session) {
  return readSetting(quiet, db, account, session);
}

export function createQuietWorkspace(options) {
  return createSettingWorkspace(quiet, options);
}
