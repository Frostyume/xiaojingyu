#!/usr/bin/env node
// DSH 生命周期外壳：
//   node tools/dsh-ensure.mjs            # 只检查：DSH 进程/端口 vs config.dsh.baseUrl
//   node tools/dsh-ensure.mjs --fix      # 端口变了就写回 config.json（自动备份）
//   node tools/dsh-ensure.mjs --json     # 机器可读
//
// 不负责启动/停止 DSH（桌面应用由用户自己打开）；也不重启桥接。
// 写回后需要重启桥接才生效：node tools/dsh-ensure.mjs --fix && <重启桥接>。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseNetstatListens, parseProcessList, isDshProcess,
  inspectDshEndpoint
} from '../runtime/kernel/health.js';
import { atomicWriteJson } from '../runtime/kernel/state-file.js';
import { createConfigWriter } from '../runtime/kernel/config-store.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const configWriter = createConfigWriter({ configFile: CONFIG_FILE, write: atomicWriteJson });
const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const FIX = args.has('--fix');

function run(cmd, argv, timeout = 8000) {
  try { return execFileSync(cmd, argv, { encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return ''; }
}

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch { return null; }
}

async function main() {
  const cfg = readJson(CONFIG_FILE);
  if (!cfg || typeof cfg !== 'object') {
    console.error('config.json 缺失或不可解析（先复制 config.example.json）');
    process.exitCode = 1;
    return;
  }
  const listens = parseNetstatListens(run('netstat', ['-ano', '-p', 'TCP']));
  const procJson = process.platform === 'win32'
    ? run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'dsh|deepseek' } | Select-Object ProcessId,Name,@{n='Cmd';e={$_.CommandLine}} | ConvertTo-Json -Compress"])
    : '';
  const procs = parseProcessList(procJson).filter(isDshProcess);
  const endpoint = await inspectDshEndpoint(cfg.dsh?.baseUrl, procs, listens);
  const { candidates, configuredPort, target } = endpoint;

  let fixed = false;
  if (FIX && target && target !== configuredPort) {
    configWriter.repairDshPort(target, cfg.dsh?.baseUrl);
    fixed = true;
  }

  const result = {
    ok: fixed || endpoint.state === 'matched',
    configuredPort,
    reachable: endpoint.reachable,
    discoveredPorts: candidates,
    pairingPorts: endpoint.pairingPorts,
    state: fixed ? 'restart-required' : endpoint.state,
    auth: endpoint.auth,
    dshProcesses: procs.length,
    fixed,
    baseUrl: fixed ? 'http://127.0.0.1:' + target : endpoint.origin,
    note: fixed ? '已更新配置，重启桥接后仍需核验鉴权' : endpoint.note,
  };
  if (JSON_OUT) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`DSH 进程 ${result.dshProcesses} 个；配置端口 ${result.configuredPort ?? '?'}；发现 ${candidates.length ? candidates.join(', ') : '无'}`);
    console.log(result.note);
  }
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error) => {
  console.error('[dsh-ensure] 失败:', error?.message ?? error);
  process.exitCode = 1;
});
