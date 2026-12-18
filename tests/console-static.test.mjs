// 控制台静态校验：在无法跑 Playwright 的环境里，替代性地检查 HTML/JS 结构契约。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 独立发语音工具在仓库上一级（不在本仓库里）：位置解析与"不在时怎么跳过"走共享口径。
import { hasVoiceTool, skipVoiceTool, voiceToolPath } from '../tools/voice-locator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'web', 'deck.html'), 'utf8');

let bad = 0;
const ok = (cond, name, extra = '') => {
  if (cond) console.log(`  OK   ${name}${extra ? ' — ' + extra : ''}`);
  else { bad++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`); }
};

console.log('## 元素 ID');
const ids = [...html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
const dups = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
ok(dups.length === 0, 'ID 唯一', dups.length ? `重复：${dups.join(', ')}` : `共 ${ids.length} 个`);
for (const id of ['voiceList', 'voiceRefreshBtn', 'voiceSendBtn', 'voiceSendTarget', 'voiceSendDryRun', 'voiceMsg']) {
  const n = (html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length;
  ok(n === 1, `语音面板元素 ${id}`, `${n} 处`);
}

console.log('## 视图 / 页面契约');
const views = [...new Set([...html.matchAll(/data-view="([a-z0-9-]+)"/g)].map((m) => m[1]))].sort();
const pages = [...new Set([...html.matchAll(/data-page="([a-z0-9-]+)"/g)].map((m) => m[1]))].sort();
ok(JSON.stringify(views) === JSON.stringify(pages), 'data-view 与 data-page 一一对应', `${views.length} 个：${views.join(', ')}`);

console.log('## 工具开关');
const tools = [...html.matchAll(/data-sim-tool="([A-Za-z]+)"/g)].map((m) => m[1]);
ok(tools.includes('sendVoice'), 'sendVoice 开关存在', `共 ${tools.length} 个开关`);
ok(new Set(tools).size === tools.length, '工具开关无重复');

console.log('## 语音面板接线');
ok(/id="voiceRefreshBtn"/.test(html) && /getElementById\('voiceRefreshBtn'\)\.addEventListener/.test(html), '刷新按钮已绑定事件');
ok(/getElementById\('voiceSendBtn'\)\.addEventListener/.test(html), '试发按钮已绑定事件');
ok(/api\('\/api\/voice\/list/.test(html), '面板调用 /api/voice/list（操作者通道，无需 key）');
ok(/api\('\/api\/voice\/send'/.test(html), '面板调用 /api/voice/send');
ok(/typeof loadVoiceLibrary === 'function'|async function loadVoiceLibrary/.test(html), 'loadVoiceLibrary 已定义');

console.log('## JS 语法');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const big = scripts.sort((a, b) => b.length - a.length)[0];
try { new Function(big); ok(true, '主 script 语法可解析', `${big.length} 字符`); }
catch (e) { ok(false, '主 script 语法', e.message); }

console.log('## 控制台离线请求分类');
const reliability = html.match(/async function refreshReliability\(\) \{[\s\S]*?\r?\n\}/)?.[0];
const render = new Function('document', 'api', 'esc', reliability + '\nreturn refreshReliability');
async function promptMeta(prompts) {
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= {} };
  const report = { ok: true, storage: { ready: true }, prompts };
  await render(document, async url => url === '/api/reliability' ? report : { entries: [] }, String)();
  return nodes.relMeta;
}
const mixed = await promptMeta({ queued: 7, backlog: { held: 5 }, flushing: 3, uncertain: 1 });
ok(/内存队列 7 条.*窗口内待核验 2 条.*过期隔离待核对 5 条.*不自动补投.*处理中 3 条.*含批次尾部.*不能视为已发送/.test(mixed.textContent)
  && mixed.textContent.includes('提交待核对 1 条') && mixed.className === 'meta err', '隔离、窗口内待核验、处理批次及提交待核对分开显示');
const heldOnly = await promptMeta({ queued: 33, backlog: { held: 33 }, flushing: 0, uncertain: 0 });
ok(/窗口内待核验 0 条.*过期隔离待核对 33 条/.test(heldOnly.textContent)
  && !heldOnly.textContent.includes('内存待补投') && heldOnly.className === 'meta err', '全部隔离时不承诺补投');
const batch = await promptMeta({ queued: 0, backlog: { held: 0 }, flushing: 4 });
ok(batch.textContent.includes('处理中 4 条') && batch.className === 'meta ok', '队列已取空仍显示处理中的批次');
const old = await promptMeta({ queued: 2 });
ok(/内存队列 2 条.*窗口内待核验 未知.*过期隔离待核对 未知.*处理中 未知/.test(old.textContent)
  && !old.textContent.includes('0 条'), '缺失字段不推断零值或可补投量');
const invalid = await promptMeta({ queued: 1, backlog: { held: 2 }, flushing: '4' });
ok(/窗口内待核验 未知.*处理中 未知/.test(invalid.textContent), '不一致或错误类型的计数不伪造负数或零');

console.log('## 重启被拒后的队列核对');
const restartBody = html.match(/async function requestConsoleRestart\(\) \{[\s\S]*?\r?\n\}/)?.[0];
const restartAction = new Function('document', 'api', 'confirm', 'setTimeout', restartBody + '\nreturn requestConsoleRestart');
async function busyNotice(sample) {
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= {} };
  const calls = [];
  const api = async url => {
    calls.push(url);
    if (url === '/api/restart') return { ok: true, id: 'mine' };
    const other = calls.length === 2;
    return { supervisor: { ...(other ? { queued: 999, backlog: { held: 999 } } : sample),
      restart: { id: other ? 'other' : 'mine', state: 'refused', reason: 'busy' } } };
  };
  await restartAction(document, api, () => true, fn => fn())();
  const notice = nodes.restartMsg.textContent;
  ok(calls.join() === '/api/restart,/api/status,/api/status' && nodes.restartBtn.disabled === false &&
    nodes.restartMsg.className === 'meta err' && !/999|PRIVATE/.test(notice), '仅核对本次拒绝回执，恢复手动操作，不自动重启或显示私密字段');
  return notice;
}
const busyMixed = await busyNotice({ queued: 7, backlog: { held: 5, owner: 'PRIVATE' }, flushing: 3 });
ok(/拒绝重启.*当前.*窗口内待核验 2 条.*过期隔离待核对 5 条.*不自动补投.*处理中 3 条.*未确认送达.*可靠性与配置/.test(busyMixed),
  '显示当前队列分类与处理批次，指明核对入口');
const busyHeld = await busyNotice({ queued: 1, backlog: { held: 1 }, flushing: 0 });
ok(/窗口内待核验 0 条.*过期隔离待核对 1 条/.test(busyHeld) && !/稍后重试|等待处理完成/.test(busyHeld),
  '仅隔离项不引导盲等');
const busyBatch = await busyNotice({ queued: 0, backlog: { held: 0 }, flushing: 4 });
ok(/处理中 4 条.*批次尾部/.test(busyBatch), '内存队列已取空仍能看到处理中的批次');
const busyInvalid = await busyNotice({ queued: 2, backlog: { held: 5 }, flushing: 'PRIVATE' });
ok(/内存队列 2 条.*分类未核验/.test(busyInvalid) && !/窗口内|过期隔离|处理中/.test(busyInvalid), '无效分类仅保留能核对的总量');
const busyLegacy = await busyNotice({});
ok(/拒绝重启.*可靠性与配置.*任务.*重试/.test(busyLegacy) && !/\d+ 条/.test(busyLegacy), '旧回执没有数量时只给核对方向');

console.log('## 重启后的新实例就绪核验');
const apiBody = html.match(/async function api\(path, method[\s\S]*?\r?\n\}/)?.[0];
const withRestart = new Function('document', 'fetch', 'localStorage', 'prompt', 'confirm', 'setTimeout', 'Date',
  apiBody + '\n' + restartBody + '\nreturn requestConsoleRestart');
async function restartSequence(...stages) {
  let now = 1000000;
  const build = { version: 'fixture', entryHash: '0123456789abcdef' };
  const request = { ok: true, id: 'ticket', previousRunId: '0'.repeat(16), targetBuild: build };
  const history = [], calls = [], button = {}, label = { set textContent(text) { history.push(text); } };
  const document = { getElementById: id => id === 'restartBtn' ? button : label };
  const fetch = async (url, options) => {
    calls.push({ url, ...options });
    if (url === '/api/restart') return stages[0] === 'denied' ? { ok: false, status: 401 } : { ok: true, json: () => request };
    const stage = stages.shift() ?? 'starting';
    if (stage === 'lost') return { ok: false, status: 401 };
    if (stage === 'disconnected') throw Error('temporary');
    if (stage === 'late') now += 60000;
    const supervisor = { ...build, at: now, runId: (stage === 'changed' ? '2' : '1').repeat(16),
      restart: { id: stage === 'different' ? 'other' : request.id, state: 'replaced' },
      console: true, guarded: true, consolePort: 8181, storage: true, stateWritable: true,
      backupError: false, volatileJobResult: false, privateStateUnverified: false, privateSessions: 0,
      qq: stage !== 'qq', receive: stage === 'qq' ? 'disconnected' : 'ok', dsh: stage !== 'starting' };
    if (stage === 'build') supervisor.entryHash = 'f'.repeat(16);
    return { ok: true, json: () => ({ supervisor, privateStateUnverified: false, privateSessions: 0,
      replyCheckpointConflicts: 0, dshReady: supervisor.dsh, snowluma: { connected: supervisor.qq, good: true, lastPacketAgoMs: 0 } }) };
  };
  const run = withRestart(document, fetch, { getItem() {}, setItem() {} }, () => 'mock', () => true,
    (fn, ms) => { now += ms; fn(); }, { now: () => now });
  await Promise.all([run(), run()]);
  if (button.disabled !== false || calls[0]?.url !== '/api/restart' || calls[0].method !== 'POST' ||
      calls.slice(1).some(c => c.url !== '/api/status' || c.method !== 'GET' || c.body !== undefined) ||
      calls.some(c => c.redirect !== 'error' || c.cache !== 'no-store')) throw Error('重启必须只提交一次，后续仅原控制台状态查询');
  return { history, text: history.at(-1), ok: label.className === 'meta ok', polls: calls.length - 1, elapsed: now - 1000000 };
}
const boot = await restartSequence('starting', 'disconnected', 'qq', 'ready');
ok(boot.ok && boot.polls === 4 && /正在核验 DSH.*正在核验 QQ.*检查通过/.test(boot.history.join(' ')),
  '控制台先启动，原新实例上游稍后就绪才报成功');
const stalled = await restartSequence('starting');
ok(!stalled.ok && stalled.elapsed === 60000 && /已绑定控制台.*超时.*DSH/.test(stalled.text), '没有延长原重启截止时间');
const late = await restartSequence('starting', 'late');
ok(!late.ok && late.polls === 2 && late.text.includes('超时'), '迟到的正常响应不能覆盖超时');
for (const stage of ['changed', 'different']) {
  const replaced = await restartSequence('starting', stage, 'ready');
  ok(!replaced.ok && replaced.polls === 2 && /再次变化.*停止/.test(replaced.text), '另一实例或另一重启回执不继承核验');
}
const drift = await restartSequence('build', 'ready');
ok(!drift.ok && drift.polls === 1 && drift.text.includes('运行版本'), '指纹不符时不等待服务启动');
const denied = await restartSequence('denied');
ok(!denied.ok && !denied.polls && denied.text.includes('未自动重发'), '更新令牌不会重发重启');
const lost = await restartSequence('starting', 'lost');
ok(!lost.ok && lost.polls === 2 && lost.text.includes('授权已失效'), '授权失效立即停止核验');

console.log('## 语音图形界面的音量控件');
if (!hasVoiceTool()) {
  // 这一整段查的是独立工具自己的页面（voice.html），仓库里没有它。
  skipVoiceTool('voice.html 的音量控件断言（volRange/volLabel/volReset/normBox/loudnessSel/previewBtn、滑块范围、事件绑定、前端 JS 可解析）');
} else {
  const voice = fs.readFileSync(voiceToolPath('public', 'voice.html'), 'utf8');
  const ids = [...voice.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
  const dups = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
  ok(dups.length === 0, 'voice.html ID 唯一', dups.length ? `重复：${dups.join(', ')}` : `共 ${ids.length} 个`);
  for (const id of ['volRange', 'volLabel', 'volReset', 'normBox', 'loudnessSel', 'previewBtn']) {
    ok(ids.includes(id), `音量控件 ${id}`);
  }
  ok(/id="volRange"[^>]*min="10"[^>]*max="400"/.test(voice), '滑块范围 10%~400%');
  ok(/volRange'\)\.addEventListener\('input'/.test(voice), '滑块 input 事件已绑定');
  ok(/previewBtn'\)\.addEventListener/.test(voice), '试听按钮已绑定');
  ok(/api\/preview/.test(voice), '试听调 /api/preview（听处理后的效果）');
  ok(/body\.normalize = true/.test(voice) && /body\.volume = volValue\(\)/.test(voice), '发送时带上音量设置');
  const scripts = [...voice.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  try { new Function(scripts[0]); ok(true, 'voice.html 前端 JS 可解析'); }
  catch (e) { ok(false, 'voice.html 前端 JS 可解析', e.message); }
}

console.log('## fixture mock 覆盖');
const fixture = fs.readFileSync(path.join(ROOT, 'tools', 'demo-console.mjs'), 'utf8');
ok(fixture.includes("case '/api/simulation/voices'"), 'fixture mock 了 /api/simulation/voices');
ok(fixture.includes("case '/api/voice/send'"), 'fixture mock 了 /api/voice/send');

console.log(bad === 0 ? '\n全部通过' : `\n${bad} 项失败`);
if (bad > 0) process.exit(1);
