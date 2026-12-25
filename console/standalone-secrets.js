// 本机 0600 推理模型密钥库：密钥只落盘 state/provider-secrets.json，绝不写入 config.json，也绝不回传明文。
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../runtime/kernel/state-file.js';

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/;

export function isValidProviderId(id) {
  return typeof id === 'string' && PROVIDER_ID_RE.test(id);
}

export function secretsFile(stateDir) {
  return path.join(stateDir, 'provider-secrets.json');
}

export function readProviderSecrets(stateDir) {
  if (!stateDir || typeof stateDir !== 'string') return {};
  try {
    const raw = fs.readFileSync(secretsFile(stateDir), 'utf8');
    const parsed = JSON.parse(raw);
    const map = parsed && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers)
      ? parsed.providers
      : {};
    const out = {};
    for (const [key, value] of Object.entries(map)) {
      if (isValidProviderId(key) && typeof value === 'string' && value.length > 0 && value.length <= 512 && !CONTROL_OR_SPACE_RE.test(value)) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function hasProviderSecret(stateDir, id) {
  if (!isValidProviderId(id)) return false;
  return Boolean(readProviderSecrets(stateDir)[id]);
}

export function writeProviderSecret(stateDir, id, apiKey) {
  if (!stateDir || typeof stateDir !== 'string') throw Object.assign(new Error('状态目录无效'), { statusCode: 400 });
  if (!isValidProviderId(id)) throw Object.assign(new Error('模型提供方 ID 不合法'), { statusCode: 400 });
  if (typeof apiKey !== 'string') throw Object.assign(new Error('API Key 必须是字符串'), { statusCode: 400 });
  const trimmed = apiKey.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_OR_SPACE_RE.test(trimmed)) {
    throw Object.assign(new Error('API Key 格式无效（不能为空、不能含空格或控制字符，且不超过 512 字符）'), { statusCode: 400 });
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const current = readProviderSecrets(stateDir);
  current[id] = trimmed;
  atomicWriteJson(secretsFile(stateDir), { version: 1, updatedAt: Date.now(), providers: current }, { mode: 0o600 });
  try { fs.chmodSync(secretsFile(stateDir), 0o600); } catch { /* Windows NTFS best effort */ }
  return true;
}

export function deleteProviderSecret(stateDir, id) {
  if (!stateDir || typeof stateDir !== 'string' || !isValidProviderId(id)) return false;
  const current = readProviderSecrets(stateDir);
  if (!(id in current)) return false;
  delete current[id];
  atomicWriteJson(secretsFile(stateDir), { version: 1, updatedAt: Date.now(), providers: current }, { mode: 0o600 });
  try { fs.chmodSync(secretsFile(stateDir), 0o600); } catch { /* Windows NTFS best effort */ }
  return true;
}

// ── SnowLuma WebUI 控制台令牌（独立 0600 文件，与模型 provider-secrets.json 隔离） ──
const SNOWLUMA_SECRET_CONTROL_RE = /[\u0000-\u001f\u007f]/;

export function snowlumaWebuiSecretFile(stateDir) {
  return path.join(stateDir, 'snowluma-webui-secret.json');
}

export function readSnowlumaWebuiSecret(stateDir) {
  if (!stateDir || typeof stateDir !== 'string') return '';
  try {
    const raw = fs.readFileSync(snowlumaWebuiSecretFile(stateDir), 'utf8');
    const parsed = JSON.parse(raw);
    const password = parsed && typeof parsed.password === 'string' ? parsed.password : '';
    if (!password || password.length > 256 || SNOWLUMA_SECRET_CONTROL_RE.test(password)) return '';
    return password;
  } catch {
    return '';
  }
}

export function hasSnowlumaWebuiSecret(stateDir) {
  return Boolean(readSnowlumaWebuiSecret(stateDir));
}

export function writeSnowlumaWebuiSecret(stateDir, password) {
  if (!stateDir || typeof stateDir !== 'string') throw Object.assign(new Error('状态目录无效'), { statusCode: 400 });
  if (typeof password !== 'string' || !password || password.length > 256 || SNOWLUMA_SECRET_CONTROL_RE.test(password)) {
    throw Object.assign(new Error('SnowLuma 令牌格式无效（不能为空、不能含控制字符，且不超过 256 字符）'), { statusCode: 400 });
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = snowlumaWebuiSecretFile(stateDir);
  atomicWriteJson(file, { version: 1, updatedAt: Date.now(), password }, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows NTFS best effort */ }
  return true;
}

export function deleteSnowlumaWebuiSecret(stateDir) {
  if (!stateDir || typeof stateDir !== 'string') return false;
  const file = snowlumaWebuiSecretFile(stateDir);
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}
