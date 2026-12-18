import { createHmac, randomBytes } from 'node:crypto';
import { dialogResumeReply, dualGrantText, pageGrantText, recoverGrantText, contextGrantText, memoryEntryInput, paperRecallIntent, trackIntent, shareableDialogText,
  syncCommand, syncGrantText, syncGranted, syncWeatherGranted, syncWebGranted, syncBothGranted, syncTasksGranted,
  syncRevoked } from './workspace-dialog.js';
import { preferenceGrantReply, preferenceRevokeReply } from './workspace-preference.js';
import { quotaGrantReply, quotaRevokeReply } from './workspace-quota.js';
import { pauseGrantReply, pauseRevokeReply } from './workspace-pause.js';
import { companionGrantReply, companionRevokeReply } from './workspace-companion.js';
import { quietGrantReply, quietRevokeReply } from './workspace-quiet.js';
import { memoryGrantReply, memoryCollectReply, containsMemoryInput, memoryRevokeReply, memoryUnconfiguredReply, memoryQuestionInput,
  memoryAnswerPlaceholder } from './workspace-memory.js';

const lifetime = 120000;
const syncPlaceholder = '请在主人私聊重新核对双端对话。';
const statsReceipt = text => typeof text === 'string' &&
  /(?:^|\n)任务概况 · \d\d:\d\d\n未结束委托 \d+ 项，其中排程中的一次性提醒 \d+ 项$/u.test(text);
const syncReplies = new Set([syncGranted, syncWeatherGranted, syncWebGranted, syncBothGranted, syncTasksGranted, syncRevoked, syncPlaceholder]);
const dualPrefix = '已连接小鲸鱼对话和基础双端对话';
const syncReceipt = text => syncReplies.has(text) || (typeof text === 'string' &&
  (text.startsWith('已开启双端对话。') || text.startsWith(dualPrefix)));
const placeholder = '请在主人私聊重新发送“查看接续”。';
const help = '请在主人私聊单独发送“查看接续”“接续对话 内容”“撤回共享”或“清空对话”。连接时请使用桌面显示的授权指令。';
const stale = '无法核实消息时间或编号，请稍后另发新消息。';
const missing = '当前没有可查看的共享消息。请在已授权的桌面对话中选择一条消息共享，再发“查看接续”。';
const time = t => Number.isSafeInteger(t) && t > 0;
const malformed = /[\p{Cc}\p{Default_Ignorable_Code_Point}\p{Cs}\u2028\u2029]/u;
const compact = value => value.normalize('NFKC').replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{P}\p{S}]/gu, '');
const memoryControl = /(?:授权|撤销)记忆/u;
const exactMemory = /^(?:授权记忆(?:草稿)? [a-f0-9]{12}|撤销记忆)$/u;
// Normalization is only for containment and sealing. Check the untouched
// message and gateway identity again before allowing any consent.
export function memoryAccessCommand(event, messageId) {
  if (!containsMemoryInput(event, text => memoryControl.test(compact(text)))) return null;
  const segment = Array.isArray(event?.message) && event.message.length === 1 && event.message[0];
  const input = segment?.data?.text;
  if (!messageId || event.message_type !== 'private' || event.group_id != null ||
      (event.post_type != null && event.post_type !== 'message') ||
      (event.sub_type != null && !['friend', 'normal'].includes(event.sub_type)) ||
      (event.sender?.user_id != null && String(event.sender.user_id) !== String(event.user_id)) ||
      (event.message_id != null && String(event.message_id) !== String(messageId)) ||
      (event.msg_id != null && String(event.msg_id) !== String(messageId)) ||
      event.reply != null || event.quote != null || event.forward != null ||
      segment?.type !== 'text' || typeof input !== 'string' || !exactMemory.test(input) ||
      Object.keys(segment).sort().join(',') !== 'data,type' || Object.keys(segment.data).join(',') !== 'text' ||
      (event.raw_message != null && event.raw_message !== input)) return 'invalid';
  return 'original';
}

// These management permissions share only the delivery protocol. Neither
// the operation nor the permission is inferred from user-supplied fields.
const permissions = [
  { kind: 'companion', label: '陪伴', command: /(?:授权|撤销)陪伴/u, exact: /^(?:授权陪伴 [a-f0-9]{12}|撤销陪伴)$/u,
    grant: 'companionGrant', ref: 'companionRef', approve: companionGrantReply, revoke: companionRevokeReply,
    consent: (w, input, stamp) => w.companionConsent?.(input, stamp), active: (w, id) => w.companionActive?.(id) },
  { kind: 'pause', label: '主动通知', command: /(?:授权|撤销)主动通知/u, exact: /^(?:授权主动通知 [a-f0-9]{12}|撤销主动通知)$/u,
    grant: 'pauseGrant', ref: 'pauseRef', approve: pauseGrantReply, revoke: pauseRevokeReply,
    consent: (w, input, stamp) => w.pauseConsent?.(input, stamp), active: (w, id) => w.pauseActive?.(id) },
  { kind: 'quota', label: '打扰预算', command: /(?:授权|撤销)打扰预算/u, exact: /^(?:授权打扰预算 [a-f0-9]{12}|撤销打扰预算)$/u,
    grant: 'quotaGrant', ref: 'quotaRef', approve: quotaGrantReply, revoke: quotaRevokeReply,
    consent: (w, input, stamp) => w.quotaConsent?.(input, stamp), active: (w, id) => w.quotaActive?.(id) },
  { kind: 'quiet', label: '静默', command: /(?:授权|撤销)静默/u, exact: /^(?:授权静默 [a-f0-9]{12}|撤销静默)$/u,
    grant: 'quietGrant', ref: 'quietRef', approve: quietGrantReply, revoke: quietRevokeReply,
    consent: (w, input, stamp) => w.quietConsent?.(input, stamp), active: (w, id) => w.quietActive?.(id) },
  { kind: 'preference', label: '偏好', command: /(?:授权|撤销)偏好/u, exact: /^(?:授权偏好 [a-f0-9]{12}|撤销偏好)$/u,
    grant: 'preferenceGrant', ref: 'preferenceRef', approve: preferenceGrantReply, revoke: preferenceRevokeReply,
    consent: (w, input, stamp) => w.preferenceConsent(input, stamp), active: (w, id) => w.preferenceActive(id) },
  { kind: 'memory', label: '记忆', command: memoryControl, exact: exactMemory,
    grant: 'memoryGrant', ref: 'memoryRef', approve: memoryGrantReply, revoke: memoryRevokeReply,
    consent: (w, input, stamp) => w.memoryConsent?.(input, stamp), active: (w, id, collect) => w.memoryActive?.(id, collect) },
];
const grantId = id => typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id);
const managementCommand = normalized => permissions.find(permission => permission.command.test(normalized));
const managementReply = p => permissions.find(({ grant, ref, approve, revoke }) =>
  Object.hasOwn(p, grant) || Object.hasOwn(p, ref) || p.text === approve || p.text === revoke ||
  (grant === 'memoryGrant' && typeof p.text === 'string' && p.text.startsWith('已授权此 DSH 页面管理私人记忆')));
const embeddedResume = /授权对话接回[a-f0-9]{12}/iu;
const exactResume = /^授权对话接回 [a-f0-9]{12}$/u;
const dualCandidate = /授权对话双端|已连接小鲸鱼对话和基础双端对话|[a-f0-9]{64}/iu;
// Each QQ command has one consent text, signing domain and, when requested,
// an independent one-use permission bound to the original sync scope.
const dualModes = [
  { mode: 'approve', command: /^授权对话双端 [a-f0-9]{12}$/u, text: dualGrantText, kind: 'dual' },
  { mode: 'page', command: /^授权对话双端整段 [a-f0-9]{12}$/u, text: pageGrantText, kind: 'dual-page' },
  { mode: 'recover', command: /^授权对话双端重连 [a-f0-9]{12}$/u, text: recoverGrantText, kind: 'dual-recover',
    active: (w, scope) => w.dialogRecoverActive?.(scope) },
  { mode: 'context', command: /^授权对话双端续聊 [a-f0-9]{12}$/u, text: contextGrantText, kind: 'dual-context',
    active: (w, scope) => w.dialogContextActive?.(scope) },
];
// Recognize quotes and pastes as private, but never normalize an approval.
export function dualDialogCommand(input) {
  if (typeof input !== 'string' || !dualCandidate.test(compact(input))) return null;
  return dualModes.find(mode => mode.command.test(input))?.mode ?? 'invalid';
}
const exactChange = /^(?:确认|放弃)更改 ([a-f0-9]{12})$/u;
// Match quoted and obfuscated decisions before any other local action, model
// prompt or transcript. Only the literal single-segment text is actionable.
export const mobileChangeCommand = value => typeof value === 'string' &&
  /^(?:确认|放弃)更改|(?:确认|放弃|取消)(?:更改|改期|修改|变更)[a-z0-9]{8,}/iu.test(compact(value));

// Route candidates before other handlers. Only the original, literal command
// can grant access, modify a grant, hand off text or request a private message.
export function dialogCommand(value) {
  if (typeof value !== 'string') return false;
  if (memoryQuestionInput(value) || mobileChangeCommand(value) || syncCommand(value) || paperRecallIntent(value) || trackIntent(value) || memoryEntryInput(value)) return true;
  const normalized = compact(value);
  return /^(?:授权对话|撤销对话|接续对话|查看接续|撤回共享|清空对话|桌面接续)/u.test(normalized) ||
    dualCandidate.test(normalized) || embeddedResume.test(normalized) || !!managementCommand(normalized);
}

export const dialogReply = p => !!p && (!!managementReply(p) || Object.hasOwn(p, 'dialogRef') || p.text === placeholder ||
  Object.hasOwn(p, 'memoryAnswer') || p.text === memoryAnswerPlaceholder ||
  Object.hasOwn(p, 'dialogSync') || syncReceipt(p.text) || statsReceipt(p.text) ||
  Object.hasOwn(p, 'dialogResume') || p.text === dialogResumeReply ||
  (typeof p.text === 'string' && p.text.startsWith('桌面接续 · ')));

export function createOwnerDialog({ workspace, allowed, owner, target, now, outbox }) {
  // The queue holds only an expiring authenticator. A restarted connector
  // cannot recover any handoff, even if the very same text is shared again.
  const secret = randomBytes(32);
  const resumeProof = (principal, session, marker, stamp, grant) => createHmac('sha256', secret)
    .update(JSON.stringify(['resume', principal, session, marker, stamp, grant])).digest('hex');
  const managementProof = (kind, principal, session, marker, stamp, grant, text) => createHmac('sha256', secret)
    .update(JSON.stringify([kind, principal, session, marker, stamp, grant, text])).digest('hex');

  function managementConsent(permission, input, marker, stamp) {
    const { label, kind } = permission;
    if (!permission.exact.test(input) || malformed.test(input)) {
      return { text: '请在主人私聊单独发送桌面显示的' + label + '授权指令，或发送“撤销' + label + '”。' };
    }
    const consent = permission.consent(workspace, input, stamp);
    if (kind === 'memory' && (!consent || consent.text === memoryUnconfiguredReply)) return { text: memoryUnconfiguredReply };
    const revoke = input === '撤销' + label;
    const collect = kind === 'memory' && input.startsWith('授权记忆草稿 ');
    const text = collect ? memoryCollectReply : revoke ? permission.revoke : permission.approve;
    if (!grantId(consent?.id) || consent.text !== text ||
        (!revoke && typeof consent.committed !== 'function')) {
      return { text: '没有匹配的' + label + '申请，或指令已过期。请在自己的 DSH 小鲸鱼页面重新申请。' };
    }
    return { text, [permission.grant]: consent.id, committed: consent.committed,
      [permission.ref]: { stamp, proof: managementProof(collect ? 'memory-collect' : kind, owner(), target(), marker, stamp, consent.id, text) } };
  }

  function selected(marker, stamp) {
    const principal = owner(), session = target();
    if (!/^owner:[1-9]\d*$/.test(principal) || session !== 'private:' + principal.slice(6)) return null;
    const shared = workspace.dialogShared();
    if (!shared || allowed() !== true || principal !== owner() || session !== target()) return null;
    const { id, text, role, at, until } = shared;
    const current = now();
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || !['user', 'assistant'].includes(role) ||
        !shareableDialogText(text) || !time(at) || !time(current) || at > current || !time(until) ||
        until <= current || until > at + 900000 || !time(stamp) || stamp > current || current - stamp >= lifetime) return null;
    if (stamp <= at) return { stale: true };
    const proof = createHmac('sha256', secret).update(JSON.stringify([
      principal, session, marker, stamp, id, role, at, until, text,
    ])).digest('hex');
    return { proof, stamp, until: Math.min(until, stamp + lifetime), text, role };
  }

  // Hold ordinary QQ answers only under the exact live grant. A forwarded
  // envelope, a restarted bridge or a new grant cannot recover these texts.
  const turns = new WeakMap();
  const previews = new WeakMap();
  function mobile(scope, key, marker, stamp, text, messageId) {
    if (memoryQuestionInput(text) || dualDialogCommand(text)) return;
    if (!scope || workspace.dialogSyncScope() !== scope || !allowed() || key !== target() ||
        !/^commitment-reply:[a-f0-9]{64}$/.test(marker)) return;
    const decision = exactChange.exec(text)?.[1];
    if (mobileChangeCommand(text) && (!decision || !time(stamp) || stamp <= scope.at ||
        stamp > now() || now() - stamp >= 60000)) return;
    if (!turns.has(scope)) turns.set(scope, new Map());
    const batch = turns.get(scope);
    if (batch.has(marker) || outbox.findByDedupe(marker)) return;
    const principal = owner();
    const started = now();
    const proof = managementProof('syncTurn', principal, key, marker, started, scope.id, '');
    batch.set(marker, null);
    // Retrieving a preview for delivery does not prove the gateway sent it.
    // Re-read the exact guarded row and its receipt before a mobile decision.
    const received = code => {
      try {
        const preview = previews.get(scope);
        if (!decision || decision !== code || !preview || preview.code !== code || !preview.id ||
            batch.get(marker) !== null || preview.marker === marker || !messageId) return false;
        const row = outbox.findByDedupe(preview.marker), id = row?.result?.message_id;
        const p = row?.payload, ref = p?.dialogSync;
        return row?.id === preview.id && row.createdAt === preview.createdAt && row.key === key &&
          row.dedupeKey === preview.marker && row.kind === 'commitment-reply' &&
          row.state === 'sent' && !row.receiptConflict && time(row.sentAt) && row.sentAt === row.updatedAt &&
          row.sentAt >= preview.checkedAt && stamp > row.sentAt && stamp <= now() && now() - stamp < 60000 &&
          (typeof id === 'string' || Number.isSafeInteger(id)) && /^-?[1-9]\d*$/.test(String(id)) &&
          String(id) !== String(messageId) && p?.owner === principal && p.type === 'command_reply' &&
          p.text === syncPlaceholder && Object.keys(p).sort().join(',') === 'dialogSync,owner,text,type' &&
          ref?.proof === preview.proof && ref.stamp === preview.started && Object.keys(ref).sort().join(',') === 'proof,stamp' &&
          allowed() === true && owner() === principal && target() === key && workspace.dialogSyncScope() === scope;
      } catch { return false; }
    };
    let sent;
    const reply = (answer, current, code) => {
      if (batch.get(marker) !== null || workspace.dialogSyncScope() !== scope) return;
      const entry = { proof, answer, started, current };
      if (code !== undefined) {
        if (typeof code !== 'string' || !/^[a-f0-9]{12}$/.test(code) ||
            typeof current !== 'function' || !answer.includes('确认更改 ' + code)) return;
        previews.set(scope, Object.assign(entry, { marker, code }));
      }
      batch.set(marker, entry);
      sent = outbox.sendCommandReply(marker, () => {
        if (workspace.dialogSyncScope() !== scope || !allowed() || owner() !== principal || target() !== key) return null;
        // Only the placeholder survives a restart. Register the fence after
        // commit, never for a duplicate or a rolled-back enqueue.
        return { key, kind: 'commitment-reply', payload: { type: 'command_reply', owner: principal,
          text: syncPlaceholder, dialogSync: { proof, stamp: started } },
          committed() {
            workspace.dialogHoldReply?.(scope, started + lifetime, () => {
              const row = outbox.findByDedupe(marker);
              return row?.kind === 'commitment-reply' && row.key === key &&
                (row.state === 'pending' || row.state === 'sending') &&
                row.payload?.dialogSync?.proof === proof && row.payload.text === syncPlaceholder;
            });
          } };
      }).catch(() => { batch.delete(marker); });
    };
    workspace.dialogMobile(scope, text, stamp, reply, received, decision ? marker.slice('commitment-reply:'.length) : undefined);
    return sent;
  }

  function prepare(input, marker, stamp) {
    const dual = dualDialogCommand(input);
    if (dual || syncCommand(input)) {
      const mode = dualModes.find(entry => entry.mode === dual);
      const exact = dual ? !!mode :
        /^(?:授权双端对话(?:任务|(?:天气)?(?:联网)?) [a-f0-9]{12}|撤销双端对话)$/u.test(input);
      if (!exact || !time(stamp) || stamp > now() || now() - stamp >= lifetime) {
        return { text: '请单独发送桌面显示的双端对话授权指令，或发送“撤销双端对话”。' };
      }
      const access = workspace.dialogConsent(input, stamp);
      if (mode && (access?.text !== mode.text || typeof access.committed !== 'function' ||
          typeof access.id !== 'string' || !/^[a-f0-9]{32}$/u.test(access.id))) {
        return { text: '没有匹配的基础双端对话申请，或指令已过期。请在自己的配对页面重新申请。' };
      }
      if (!access.id) return { text: access.text };
      const kind = mode?.kind ?? 'sync';
      const proof = managementProof(kind, owner(), target(), marker, stamp, access.id, access.text);
      return { text: access.text, dialogSync: { id: access.id, stamp, proof }, committed: access.committed };
    }
    if (paperRecallIntent(input)) {
      return { text: '我没有浏览器阅读记录。请在 DSH 小鲸鱼对话里问我，单独授权后可核对最近收藏和本次选中的论文。' };
    }
    if (trackIntent(input)) {
      return { text: '未创建委托。请在 DSH 小鲸鱼对话中说“帮我持续跟进这个项目”，填写步骤并单独确认。已有项目可用“查询委托 编号”核对。' };
    }
    if (memoryEntryInput(input)) {
      return { text: '没有保存这条记忆。请在 DSH 小鲸鱼对话中输入，单独授权私人记忆，核对后再确认保存。' };
    }
    if (input.length > 512) return { text: help };
    const text = input.trim();
    const at = now();
    if (!time(stamp) || stamp > at || at - stamp >= lifetime) return { text: stale };
    const permission = managementCommand(compact(input));
    if (permission) return managementConsent(permission, input, marker, stamp);
    if (malformed.test(input)) return { text: help };
    if (text !== '查看接续') {
      // A pasted or quoted code must never be forwarded as ordinary handoff text.
      const resume = exactResume.test(input);
      if (!resume && (embeddedResume.test(compact(input)) ||
          !/^(?:授权对话 +[a-f0-9]{12}|接续对话 +.{1,460}|撤销对话|撤回共享|清空对话)$/iu.test(text))) return { text: help };
      const consent = workspace.dialogConsent(text, stamp);
      if (resume && consent.id) {
        if (consent.text !== dialogResumeReply || typeof consent.committed !== 'function' ||
            typeof consent.id !== 'string' || !/^[a-f0-9]{32}$/.test(consent.id)) return { text: stale };
        return { text: consent.text, dialogGrant: consent.id, committed: consent.committed,
          dialogResume: { stamp, proof: resumeProof(owner(), target(), marker, stamp, consent.id) } };
      }
      return { text: consent.text, ...(consent.id && { dialogGrant: consent.id }), committed: consent.committed };
    }
    try {
      const entry = selected(marker, stamp);
      if (entry?.stale) return { text: '无法确定先分享还是先查询。请等 1 秒后另发“查看接续”。' };
      if (entry) return { text: placeholder, dialogRef: { stamp, proof: entry.proof, until: entry.until } };
    } catch { /* Never expose connector details. */ }
    return { text: missing };
  }

  function delivery(item) {
    const p = item.payload, ref = p.dialogRef, at = now();
    if (Object.hasOwn(p, 'memoryAnswer') || p.text === memoryAnswerPlaceholder) return workspace.memoryDelivery?.(item) ?? null;
    // The stored envelope must never carry the private analysis itself.
    if (statsReceipt(p.text)) return null;
    if (Object.hasOwn(p, 'dialogSync') || syncReceipt(p.text)) {
      const { id, stamp, proof } = p.dialogSync ?? {};
      if (item.kind !== 'commitment-reply' || !/^commitment-reply:[a-f0-9]{64}$/.test(item.dedupeKey) ||
          item.key !== target() || p.owner !== owner() || p.type !== 'command_reply' ||
          Object.keys(p).sort().join(',') !== 'dialogSync,owner,text,type' || !allowed() ||
          !time(stamp) || !time(item.createdAt) || item.createdAt < stamp || item.createdAt > at ||
          at - stamp >= lifetime || !grantId(proof)) return null;
      const scope = workspace.dialogSyncScope();
      if (p.text === syncPlaceholder) {
        const entry = scope && turns.get(scope)?.get(item.dedupeKey);
        if (!entry || entry.started !== stamp || entry.proof !== proof ||
            Object.keys(p.dialogSync).sort().join(',') !== 'proof,stamp') return null;
        if (statsReceipt(entry.answer) && (scope.tasks !== 'counts-v1' || typeof entry.current !== 'function')) return null;
        if (entry.current && (entry.current() !== true || workspace.dialogSyncScope() !== scope ||
            !allowed() || p.owner !== owner() || item.key !== target())) return null;
        if (entry.code) {
          if (previews.get(scope) !== entry || item.state !== 'sending' || !time(item.id)) return null;
          Object.assign(entry, { id: item.id, createdAt: item.createdAt, checkedAt: at });
        }
        return entry.answer;
      }
      const dual = dualModes.find(mode => mode.text === p.text);
      const fullPage = dual?.mode === 'page';
      if (scope && (fullPage ? scope.duration !== 'page-v1' : Object.hasOwn(scope, 'duration'))) return null;
      if (dual && (!scope || !time(at) || !time(scope.at) || !time(scope.until) || scope.at < stamp ||
          scope.at > at || scope.until <= at ||
          (fullPage ? scope.until !== scope.at + 900000 : scope.until > scope.at + 600000) ||
          ['tasks', 'weather', 'web'].some(field => Object.hasOwn(scope, field)))) return null;
      if (dual?.active && dual.active(workspace, scope) !== true) return null;
      const approved = dual?.text ?? syncGrantText(scope);
      const kind = dual?.kind ?? 'sync';
      if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) ||
          Object.keys(p.dialogSync).sort().join(',') !== 'id,proof,stamp' ||
          proof !== managementProof(kind, p.owner, item.key, item.dedupeKey, stamp, id, p.text) ||
          (p.text === syncRevoked ? scope || !workspace.dialogActive(id) : p.text !== approved || scope?.id !== id)) return null;
      return p.text;
    }
    const permission = managementReply(p);
    if (permission) {
      const receipt = p[permission.ref], id = p[permission.grant];
      const collect = permission.kind === 'memory' && p.text === memoryCollectReply;
      const { stamp, proof } = receipt ?? {};
      const keys = ['owner', permission.grant, permission.ref, 'text', 'type'].sort().join(',');
      if (item.kind !== 'commitment-reply' || !/^commitment-reply:[a-f0-9]{64}$/.test(item.dedupeKey) ||
          item.key !== target() || p.owner !== owner() || p.type !== 'command_reply' ||
          (!collect && ![permission.approve, permission.revoke].includes(p.text)) || !grantId(id) ||
          Object.keys(p).sort().join(',') !== keys ||
          !time(at) || !time(stamp) || !time(item.createdAt) || item.createdAt < stamp || item.createdAt > at ||
          at - stamp >= lifetime || Object.keys(receipt).sort().join(',') !== 'proof,stamp' ||
          proof !== managementProof(collect ? 'memory-collect' : permission.kind, p.owner, item.key, item.dedupeKey, stamp, id, p.text) ||
          permission.active(workspace, id, collect ? 'draft-v1' : undefined) !== true || allowed() !== true) return null;
      return p.text;
    }
    if (Object.hasOwn(p, 'dialogResume') || p.text === dialogResumeReply) {
      const { stamp, proof } = p.dialogResume ?? {};
      if (item.kind !== 'commitment-reply' || !/^commitment-reply:[a-f0-9]{64}$/.test(item.dedupeKey) ||
          item.key !== target() || p.owner !== owner() || p.type !== 'command_reply' || p.text !== dialogResumeReply ||
          Object.keys(p).sort().join(',') !== 'dialogGrant,dialogResume,owner,text,type' ||
          !time(at) || !time(stamp) || !time(item.createdAt) || item.createdAt < stamp || item.createdAt > at ||
          at - stamp >= lifetime || Object.keys(p.dialogResume).sort().join(',') !== 'proof,stamp' ||
          proof !== resumeProof(p.owner, item.key, item.dedupeKey, stamp, p.dialogGrant) ||
          !workspace.dialogActive(p.dialogGrant) || allowed() !== true) return null;
      return dialogResumeReply;
    }
    if (item.kind !== 'commitment-reply' || !/^commitment-reply:[a-f0-9]{64}$/.test(item.dedupeKey) ||
        item.key !== target() || p.owner !== owner() || p.type !== 'command_reply' || p.text !== placeholder ||
        Object.keys(p).sort().join(',') !== 'dialogRef,owner,text,type' ||
        !ref || Object.keys(ref).sort().join(',') !== 'proof,stamp,until' ||
        typeof ref.proof !== 'string' || !/^[a-f0-9]{64}$/.test(ref.proof) ||
        !time(item.createdAt) || !time(ref.stamp) || ref.stamp > item.createdAt || item.createdAt > at ||
        !time(ref.until) || ref.until <= at || ref.until > ref.stamp + lifetime) return null;
    const entry = selected(item.dedupeKey, ref.stamp);
    if (!entry || entry.proof !== ref.proof || entry.until !== ref.until || now() >= ref.until) return null;
    const speaker = entry.role === 'assistant' ? '小鲸鱼' : '你';
    return ['桌面接续 · ' + speaker + '的消息（仅供阅读）', '┃ ' + entry.text.replaceAll('\n', '\n┃ '),
      '要把回复带回桌面，请发送“接续对话 内容”。'].join('\n');
  }
  return { prepare, delivery, mobile };
}
