import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { requestRestart, supervisorView, runtimeBuild } from '../runtime/kernel/supervisor.js';

const dir = fileURLToPath(new URL('../state/', import.meta.url));
const targetBuild = runtimeBuild(fileURLToPath(new URL('../', import.meta.url)),
  fileURLToPath(new URL('../app/whale.js', import.meta.url)));
try {
  const id = requestRestart(dir);
  let resumed = false;
  for (let n = 0; n < 60; n++) {
    await delay(1000);
    const next = supervisorView(dir);
    if (next?.restart?.id !== id) continue;
    if (next.restart.state === 'refused' && next.restart.reason === 'private') {
      throw new Error('后台静默记录写入未确认，已拒绝重启。请保留原实例，检查会话文件和数据库后重新提交。');
    }
    if (next.restart.state === 'refused' && next.restart.reason === 'usage') {
      throw new Error('预算用量仅存于内存，已拒绝重启。请保留原实例，检查用量账本和 SQLite 写入。');
    }
    if (next.restart.state === 'refused' && next.restart.reason === 'settlement') {
      throw new Error('任务结果仅存于内存，已拒绝重启。请保持原实例运行，恢复 SQLite 写入并核对任务结果。');
    }
    if (next.restart.state === 'refused') throw new Error(next.restart.reason === 'busy'
      ? '桥接忙碌，已拒绝重启。请在控制台“可靠性与配置”核对队列和任务，再决定是否重试。若有过期隔离请求，请核对原会话，这些请求不会自动补投。'
      : '原实例拒绝退出，请核查会话存储与目录权限');
    if (next.restart.state === 'replaced') {
      console.log('已确认受守护实例更换及控制台绑定。QQ、DSH、存储与备份需独立验收。');
      if (!targetBuild.version || targetBuild.version !== next.version ||
          !/^[0-9a-f]{16}$/.test(targetBuild.entryHash) || targetBuild.entryHash !== next.entryHash) {
        console.warn('未确认目标版本及运行源码指纹一致。请核对启动目录和版本，勿自动再次重启。');
        process.exitCode = 2;
      }
      if (next.privateStateUnverified !== false) console.warn('新实例的后台静默记录仍需核对，请检查运行版本及会话存储。');
      resumed = true;
      break;
    }
  }
  if (!resumed) throw new Error('未确认替换实例就绪，停止等待，请检查守护窗口');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
