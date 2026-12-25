// 本机 0600 推理模型密钥库：密钥只落盘 state/provider-secrets.json，绝不写入 config.json，也绝不回传明文。
import crypto from 'node:crypto';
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

// ── 只读 IMAP 邮箱账号（独立 0600 文件，与 provider-secrets.json / snowluma-webui-secret.json 隔离） ──
const MAIL_ALIAS_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const MAIL_PROVIDERS = new Set(['qq', '163', '126', 'gmail', 'outlook', 'custom']);
const MAIL_HOST_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const MAIL_EMAIL_RE = /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$/;
const MAIL_AUTH_CTRL_RE = /[\u0000-\u001f\u007f]/;
const MAIL_CTRL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const MAIL_BODY_CTRL_BIDI_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const MAIL_DRAFT_ID_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const MAX_MAIL_ACCOUNTS = 8;
const MAX_MAIL_DRAFTS = 50;

function badInput(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function isValidMailHost(host) {
  return typeof host === 'string'
    && host.length > 0
    && host.length <= 253
    && !MAIL_AUTH_CTRL_RE.test(host)
    && !/\s/.test(host)
    && MAIL_HOST_RE.test(host);
}

function isValidMailAddress(address) {
  return typeof address === 'string'
    && address.length > 0
    && address.length <= 160
    && !MAIL_CTRL_BIDI_RE.test(address)
    && MAIL_EMAIL_RE.test(address);
}

function parseMailPort(raw) {
  if (raw === undefined || raw === null || raw === '') return 993;
  const num = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && /^\d{1,5}$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return 0;
  return num;
}

function sanitizeMailAccountEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const alias = typeof entry.alias === 'string' ? entry.alias.trim() : '';
  const provider = typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : '';
  const host = typeof entry.host === 'string' ? entry.host.trim().toLowerCase().replace(/\.$/, '') : '';
  const port = parseMailPort(entry.port);
  const address = typeof entry.address === 'string' ? entry.address.trim() : '';
  const authCode = typeof entry.authCode === 'string' ? entry.authCode : '';
  if (!MAIL_ALIAS_RE.test(alias)) return null;
  if (!MAIL_PROVIDERS.has(provider)) return null;
  if (!isValidMailHost(host)) return null;
  if (!port) return null;
  if (!isValidMailAddress(address)) return null;
  if (!authCode || authCode.length > 256 || MAIL_AUTH_CTRL_RE.test(authCode)) return null;
  const now = Date.now();
  const createdAt = Number.isFinite(entry.createdAt) && entry.createdAt > 0 ? Math.trunc(entry.createdAt) : now;
  const updatedAt = Number.isFinite(entry.updatedAt) && entry.updatedAt > 0 ? Math.trunc(entry.updatedAt) : createdAt;
  return { alias, provider, host, port, address, authCode, createdAt, updatedAt };
}

function publicMailAccount(account) {
  const { authCode: _omit, ...rest } = account;
  return rest;
}

export function mailImapAccountsFile(stateDir) {
  return path.join(stateDir, 'mail-imap-accounts.json');
}

export function readMailImapAccounts(stateDir) {
  if (!stateDir || typeof stateDir !== 'string') return [];
  try {
    const raw = fs.readFileSync(mailImapAccountsFile(stateDir), 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const clean = sanitizeMailAccountEntry(item);
      if (!clean || seen.has(clean.alias)) continue;
      seen.add(clean.alias);
      out.push(clean);
      if (out.length >= MAX_MAIL_ACCOUNTS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveMailImapAccount(stateDir, account) {
  if (!stateDir || typeof stateDir !== 'string') throw badInput('状态目录无效');
  if (!account || typeof account !== 'object' || Array.isArray(account)) throw badInput('邮箱账号参数无效');

  const alias = typeof account.alias === 'string' ? account.alias.trim() : '';
  if (!MAIL_ALIAS_RE.test(alias)) {
    throw badInput('账号别名无效（需以小写字母开头，仅含小写字母、数字、短横线或下划线，长度 1–24）');
  }
  const provider = typeof account.provider === 'string' ? account.provider.trim().toLowerCase() : '';
  if (!MAIL_PROVIDERS.has(provider)) {
    throw badInput('不支持的邮箱服务商预设');
  }
  const host = typeof account.host === 'string' ? account.host.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!isValidMailHost(host)) {
    throw badInput('IMAP 服务器地址无效（需为不超过 253 字符的 ASCII 域名）');
  }
  const port = parseMailPort(account.port);
  if (!port) {
    throw badInput('IMAP 端口必须是 1–65535 的整数');
  }
  const address = typeof account.address === 'string' ? account.address.trim() : '';
  if (!isValidMailAddress(address)) {
    throw badInput('邮箱地址格式无效');
  }
  const authCode = typeof account.authCode === 'string' ? account.authCode : '';
  if (!authCode || authCode.length > 256 || MAIL_AUTH_CTRL_RE.test(authCode)) {
    throw badInput('授权码/应用专用密码无效（不能为空、不能含控制字符，且不超过 256 字符）');
  }

  const current = readMailImapAccounts(stateDir);
  const existingIdx = current.findIndex((item) => item.alias === alias);
  if (existingIdx === -1 && current.length >= MAX_MAIL_ACCOUNTS) {
    throw badInput(`最多只能保存 ${MAX_MAIL_ACCOUNTS} 个邮箱账号`);
  }
  const now = Date.now();
  const saved = {
    alias,
    provider,
    host,
    port,
    address,
    authCode,
    createdAt: existingIdx >= 0 ? current[existingIdx].createdAt : now,
    updatedAt: now,
  };
  const next = [...current];
  if (existingIdx >= 0) next[existingIdx] = saved;
  else next.push(saved);

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = mailImapAccountsFile(stateDir);
  atomicWriteJson(file, { version: 1, updatedAt: now, accounts: next }, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows NTFS best effort */ }
  return publicMailAccount(saved);
}

export function deleteMailImapAccount(stateDir, alias) {
  if (!stateDir || typeof stateDir !== 'string') return false;
  const target = typeof alias === 'string' ? alias.trim() : '';
  if (!MAIL_ALIAS_RE.test(target)) return false;
  const current = readMailImapAccounts(stateDir);
  const next = current.filter((item) => item.alias !== target);
  if (next.length === current.length) return false;
  const file = mailImapAccountsFile(stateDir);
  atomicWriteJson(file, { version: 1, updatedAt: Date.now(), accounts: next }, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows NTFS best effort */ }
  return true;
}

// ── 本机邮件草稿（独立 0600 文件，仅存本机，绝不自动发送） ──
function sanitizeMailDraftEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  const alias = typeof entry.alias === 'string' ? entry.alias.trim() : '';
  const to = typeof entry.to === 'string' ? entry.to.trim() : '';
  const subject = typeof entry.subject === 'string' ? entry.subject.trim() : '';
  const body = typeof entry.body === 'string' ? entry.body.replace(/\r\n?/g, '\n') : '';
  if (!MAIL_DRAFT_ID_RE.test(id)) return null;
  if (alias && !MAIL_ALIAS_RE.test(alias)) return null;
  if (to && !isValidMailAddress(to)) return null;
  if (!subject || subject.length > 200 || MAIL_CTRL_BIDI_RE.test(subject)) return null;
  if (!body || body.length > 2000 || MAIL_BODY_CTRL_BIDI_RE.test(body)) return null;
  const now = Date.now();
  const createdAt = Number.isFinite(entry.createdAt) && entry.createdAt > 0 ? Math.trunc(entry.createdAt) : now;
  const updatedAt = Number.isFinite(entry.updatedAt) && entry.updatedAt > 0 ? Math.trunc(entry.updatedAt) : createdAt;
  return { id, alias, to, subject, body, createdAt, updatedAt };
}

function sortDraftsNewestFirst(list) {
  return [...list].sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
}

export function mailLocalDraftsFile(stateDir) {
  return path.join(stateDir, 'mail-local-drafts.json');
}

export function readMailLocalDrafts(stateDir) {
  if (!stateDir || typeof stateDir !== 'string') return [];
  try {
    const raw = fs.readFileSync(mailLocalDraftsFile(stateDir), 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.drafts) ? parsed.drafts : [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const clean = sanitizeMailDraftEntry(item);
      if (!clean || seen.has(clean.id)) continue;
      seen.add(clean.id);
      out.push(clean);
    }
    return sortDraftsNewestFirst(out).slice(0, MAX_MAIL_DRAFTS);
  } catch {
    return [];
  }
}

export function saveMailLocalDraft(stateDir, draft) {
  if (!stateDir || typeof stateDir !== 'string') throw badInput('状态目录无效');
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw badInput('草稿参数无效');

  let id = '';
  if (draft.id !== undefined && draft.id !== null && String(draft.id).trim() !== '') {
    if (typeof draft.id !== 'string' || !MAIL_DRAFT_ID_RE.test(draft.id.trim())) {
      throw badInput('草稿 ID 格式无效');
    }
    id = draft.id.trim();
  } else {
    id = `d_${crypto.randomBytes(6).toString('hex')}`;
  }

  let alias = '';
  if (draft.alias !== undefined && draft.alias !== null && draft.alias !== '') {
    if (typeof draft.alias !== 'string') throw badInput('账号别名格式无效');
    alias = draft.alias.trim();
    if (alias && !MAIL_ALIAS_RE.test(alias)) {
      throw badInput('账号别名无效');
    }
  }

  let to = '';
  if (draft.to !== undefined && draft.to !== null && draft.to !== '') {
    if (typeof draft.to !== 'string') throw badInput('收件人格式无效');
    to = draft.to.trim();
    if (to && !isValidMailAddress(to)) {
      throw badInput('收件人邮箱地址格式无效');
    }
  }

  if (typeof draft.subject !== 'string') throw badInput('邮件主题必须是字符串');
  const subject = draft.subject.trim();
  if (!subject || subject.length > 200 || MAIL_CTRL_BIDI_RE.test(subject)) {
    throw badInput('邮件主题无效（需为 1–200 字符，且不含控制字符）');
  }

  if (typeof draft.body !== 'string') throw badInput('邮件正文必须是字符串');
  const body = draft.body.replace(/\r\n?/g, '\n');
  if (!body || body.length > 2000 || MAIL_BODY_CTRL_BIDI_RE.test(body)) {
    throw badInput('邮件正文无效（需为 1–2000 字符，且不含非法控制字符）');
  }

  const current = readMailLocalDrafts(stateDir);
  const existingIdx = current.findIndex((item) => item.id === id);
  const now = Date.now();
  const saved = {
    id,
    alias,
    to,
    subject,
    body,
    createdAt: existingIdx >= 0 ? current[existingIdx].createdAt : now,
    updatedAt: now,
  };
  const next = existingIdx >= 0
    ? current.map((item, idx) => (idx === existingIdx ? saved : item))
    : [saved, ...current];
  const trimmed = sortDraftsNewestFirst(next).slice(0, MAX_MAIL_DRAFTS);

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = mailLocalDraftsFile(stateDir);
  atomicWriteJson(file, { version: 1, updatedAt: now, drafts: trimmed }, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows NTFS best effort */ }
  return saved;
}

export function deleteMailLocalDraft(stateDir, id) {
  if (!stateDir || typeof stateDir !== 'string') return false;
  const target = typeof id === 'string' ? id.trim() : '';
  if (!MAIL_DRAFT_ID_RE.test(target)) return false;
  const current = readMailLocalDrafts(stateDir);
  const next = current.filter((item) => item.id !== target);
  if (next.length === current.length) return false;
  const file = mailLocalDraftsFile(stateDir);
  atomicWriteJson(file, { version: 1, updatedAt: Date.now(), drafts: next }, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows NTFS best effort */ }
  return true;
}
