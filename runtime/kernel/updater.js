// 自动更新检查器（Tauri 2 兼容 latest.json）：
// 严格限定 HTTPS + github.com / objects.githubusercontent.com 主机白名单，8s 超时，
// 404 / 断网 / 解析异常 / 未签名均优雅降级，绝不抛未捕获异常。

export const DEFAULT_UPDATE_MANIFEST_URL = 'https://github.com/Frostyume/xiaojingyu/releases/latest/download/latest.json';
const ALLOWED_UPDATE_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'raw.githubusercontent.com']);

function parseSemver(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(raw ?? '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  return pa.pre > pb.pre ? 1 : -1;
}

export function isAllowedUpdateUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:'
      && (!u.port || u.port === '443')
      && ALLOWED_UPDATE_HOSTS.has(u.hostname.toLowerCase())
      && !u.username
      && !u.password;
  } catch {
    return false;
  }
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_REDIRECT_HOPS = 3;

async function readManifestTextLimited(res, maxBytes = MAX_MANIFEST_BYTES) {
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error('manifest-too-large');
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('manifest-too-large');
  return text;
}

export async function checkForUpdates({
  currentVersion = '0.0.0',
  manifestUrl = DEFAULT_UPDATE_MANIFEST_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  const checkedAt = Date.now();
  const cleanCurrent = String(currentVersion || '0.0.0').replace(/^v/, '');
  const targetUrl = String(manifestUrl || DEFAULT_UPDATE_MANIFEST_URL).trim();

  if (!isAllowedUpdateUrl(targetUrl)) {
    return {
      ok: false,
      checkedAt,
      currentVersion: cleanCurrent,
      latestVersion: cleanCurrent,
      updateAvailable: false,
      signatureStatus: 'unsigned',
      reason: 'manifest-url-blocked',
      message: '更新源地址不在允许的 GitHub HTTPS 白名单内。',
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      checkedAt,
      currentVersion: cleanCurrent,
      latestVersion: cleanCurrent,
      updateAvailable: false,
      signatureStatus: 'unsigned',
      reason: 'no-fetch',
      message: '当前运行环境不支持 HTTP 更新检查。',
    };
  }

  try {
    const reqTimeout = Math.max(1000, Math.min(15000, Number(timeoutMs) || 8000));
    let currentUrl = targetUrl;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (!isAllowedUpdateUrl(currentUrl)) {
        return {
          ok: false,
          checkedAt,
          currentVersion: cleanCurrent,
          latestVersion: cleanCurrent,
          updateAvailable: false,
          signatureStatus: 'unsigned',
          reason: 'redirect-blocked',
          message: '更新跳转目标不在允许的 GitHub HTTPS 白名单内。',
        };
      }
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(reqTimeout),
      });
      if (res.status >= 300 && res.status < 400) {
        const location = typeof res.headers?.get === 'function' ? res.headers.get('location') : res.headers?.location;
        if (!location || hop >= MAX_REDIRECT_HOPS) {
          return {
            ok: false,
            checkedAt,
            currentVersion: cleanCurrent,
            latestVersion: cleanCurrent,
            updateAvailable: false,
            signatureStatus: 'unsigned',
            reason: 'too-many-redirects',
            message: '更新清单重定向异常或超过安全跳数上限。',
          };
        }
        currentUrl = new URL(String(location), currentUrl).toString();
        continue;
      }
      break;
    }
    if (res.status === 404) {
      return {
        ok: true,
        checkedAt,
        currentVersion: cleanCurrent,
        latestVersion: cleanCurrent,
        updateAvailable: false,
        signatureStatus: 'unsigned',
        reason: 'manifest-not-published',
        message: '尚未检测到已发布的更新清单（latest.json），当前已是本地版本。',
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        checkedAt,
        currentVersion: cleanCurrent,
        latestVersion: cleanCurrent,
        updateAvailable: false,
        signatureStatus: 'unsigned',
        reason: `http-${res.status}`,
        message: `检查更新暂不可用（HTTP ${res.status}），可稍后重试。`,
      };
    }
    const text = await readManifestTextLimited(res, MAX_MANIFEST_BYTES);
    const manifest = JSON.parse(text);
    const latestRaw = String(manifest?.version ?? '').trim();
    const latestVersion = latestRaw.replace(/^v/, '');
    if (!parseSemver(latestVersion)) {
      return {
        ok: false,
        checkedAt,
        currentVersion: cleanCurrent,
        latestVersion: cleanCurrent,
        updateAvailable: false,
        signatureStatus: 'unsigned',
        reason: 'manifest-invalid',
        message: '更新清单格式无效。',
      };
    }
    const platforms = manifest?.platforms && typeof manifest.platforms === 'object' ? manifest.platforms : {};
    for (const entry of Object.values(platforms)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.url && !isAllowedUpdateUrl(entry.url)) {
        return {
          ok: false,
          checkedAt,
          currentVersion: cleanCurrent,
          latestVersion: cleanCurrent,
          updateAvailable: false,
          signatureStatus: 'unsigned',
          reason: 'asset-url-blocked',
          message: '更新清单中的安装包地址不在允许的 GitHub HTTPS 白名单内。',
        };
      }
      if (entry.sha256 !== undefined && entry.sha256 !== '' && !SHA256_HEX_RE.test(String(entry.sha256))) {
        return {
          ok: false,
          checkedAt,
          currentVersion: cleanCurrent,
          latestVersion: cleanCurrent,
          updateAvailable: false,
          signatureStatus: 'unsigned',
          reason: 'asset-sha256-invalid',
          message: '更新清单中的 sha256 校验值格式无效。',
        };
      }
    }
    const hasSig = Object.values(platforms).some((p) => p && typeof p.signature === 'string' && p.signature.trim().length > 20);
    const updateAvailable = compareSemver(latestVersion, cleanCurrent) > 0;
    return {
      ok: true,
      checkedAt,
      currentVersion: cleanCurrent,
      latestVersion,
      updateAvailable,
      signatureStatus: hasSig ? 'signed' : 'unsigned',
      notes: String(manifest?.notes ?? '').slice(0, 800),
      pubDate: String(manifest?.pub_date ?? '').slice(0, 60),
      platforms: Object.keys(platforms),
      message: updateAvailable
        ? `发现新版本 v${latestVersion}（签名状态：${hasSig ? '已签名' : '未签名'}）`
        : `当前已是最新版本 v${cleanCurrent}。`,
    };
  } catch (err) {
    return {
      ok: false,
      checkedAt,
      currentVersion: cleanCurrent,
      latestVersion: cleanCurrent,
      updateAvailable: false,
      signatureStatus: 'unsigned',
      reason: 'network-error',
      message: `检查更新失败（网络不可达或超时）：${String(err?.message || err).slice(0, 120)}`,
    };
  }
}
