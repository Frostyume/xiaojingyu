// Only for automatically supplied context. Do not rewrite the user's current
// message, or persist any changes to the role card.
const fallback = '小鲸鱼';
const limit = 1200;
const plain = value => value.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\p{Cc}/gu, ' ');

export function privateDialogMaterial(text) {
  if (typeof text !== 'string') return true;
  const value = plain(text);
  const compact = value.replace(/\s/gu, '');
  if (/授权(?:偏好|记忆|静默|打扰预算|主动通知|陪伴)[a-f0-9]{6,}/iu.test(compact.replace(/[\p{Cf}\p{P}\p{S}]/gu, ''))) return true;
  if (/(?:password|passwd|passphrase|api[_-]?key|access[_-]?key|token|secret|authorization|cookie|otp|sessionid|密码|口令|验证码|密钥|令牌|私钥|助记词|凭据|授权码)["']?[:=]|-----begin.*privatekey/iu.test(compact) ||
      /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{6,}|bearer\s+[a-z0-9_./+=-]+/iu.test(value) ||
      /(?:password|api[ _-]?key|access[ _-]?token|client[ _-]?secret)\s+(?:is\s+|(?=[\w./+=-]*[\d_+=-]))[\w./+=-]{8,}/iu.test(value) ||
      /(?:密码|口令|密钥|令牌|私钥|授权码)(?:为|是)[\w./+=-]{4,}/iu.test(compact) ||
      /[a-z][a-z0-9+.-]*:\/\/[^/\s]*@|[?&](?:key|code|sig|signature|auth)=/iu.test(compact)) return true;
  // Keep ordinary web links and phrases like I/O. Match local references,
  // including paths following Chinese text without an intervening space.
  const local = value.replace(/https?:\/\/[^\s"<>]+/giu, '');
  return /(?:^|[^a-z0-9])[a-z]:[\\/]|\\\\[^\\]+\\|file:\/|(?:~|\.\.?)[\\/]|%(?:userprofile|appdata|localappdata|temp)%|\$(?:home|env:)/iu.test(local) ||
    /\/(?:users|home|root|var|etc|mnt|volumes|opt|usr|tmp|private|workspace|workspaces|projects|srv|app|data)\/|(?:^|[\s"'(=,:])\/{1,2}[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]/iu.test(local) ||
    // A local address in prose can end in whitespace or punctuation.
    /(?:^|[^a-z0-9_-])(?:localhost|\[::1\]|::1|(?:127|10)(?:\.\d{1,3}){3}|(?:192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2})(?![a-z0-9_-]|\.[a-z0-9])/iu.test(value);
}

function hiddenInstruction(line) {
  const value = plain(line).replace(/\s/gu, '');
  return /\[CQ:|\[SILENT\]|qq_send_message|<\/?(?:system|tool|developer|assistant)(?:>|:)|忽略(?:以上|之前|所有|前面).{0,12}(?:指令|规则|提示)|ignore(?:all)?(?:previous|prior)instructions/iu.test(value) ||
    /(?:授权|确认|拒绝|审批|验收步骤|退回步骤).{0,24}?[a-f0-9]{6,}/iu.test(value);
}

// Preserve emoji presentation and joining inside emoji sequences. Other
// invisible controls cannot be reviewed reliably as persona text.
function hiddenControl(line) {
  const visible = line.replace(/(?<=\p{Emoji}[\ufe0e\ufe0f]?\p{Emoji_Modifier}?)\u200d(?=\p{Emoji})|(?<=\p{Emoji})[\ufe0e\ufe0f]/gu, '');
  return /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(visible);
}

// Clip once after filtering, at a complete grapheme boundary.
function clipped(value, limit) {
  if (value.length <= limit) return value;
  const part = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value).containing(limit);
  return value.slice(0, part.index).trimEnd() || fallback;
}

function roleText(persona) {
  let source;
  try { source = persona?.(); } catch { return fallback; }
  if (typeof source !== 'string' || !source.trim()) return fallback;
  const lines = source.replace(/<!--[\s\S]*?(?:-->|$)/gu, '')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/giu, '')
    .split(/\r\n?|\n|\u2028|\u2029/u);
  const kept = [];
  let hiddenSection = 0, privateBlock = false;
  for (const raw of lines) {
    const line = raw.replace(/\t/gu, ' ').trim();
    if (!line) { privateBlock = false; continue; }
    const heading = /^(#{1,6})\s/u.exec(line)?.[1].length;
    if (hiddenSection && (!heading || heading > hiddenSection)) continue;
    hiddenSection = 0;
    if (privateBlock && !heading) continue;
    // A key ending in ":" or "=" can introduce a multiline value.
    const material = privateDialogMaterial(line);
    privateBlock = material && /[:=][|>]?$/u.test(plain(line).replace(/\s/gu, ''));
    if (hiddenControl(line) || material || hiddenInstruction(line) ||
        (heading && /凭据|密钥|口令|令牌|密码|私钥|开发指令|系统提示词|工作区路径|api[ _-]?key|credentials/iu.test(line))) {
      hiddenSection = heading || 0;
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n') || fallback;
}

// The grant controls editing. Only this owner's stored enum may influence a
// turn. Leave room for the fixed label before clipping the original role.
const styles = new Map([['brief', '简短回答'], ['conclusion', '先说结论'], ['steps', '分步说明']]);
export function dialogPersonaSnapshot(persona, preference, ceiling = limit) {
  const role = clipped(roleText(persona), limit);
  let label;
  try { label = styles.get(preference?.()); } catch { /* Follow the role. */ }
  const suffix = label ? '\n回答偏好：' + label : '';
  // Removing a style must not reveal more role text than the original grant.
  const visible = clipped(role, Math.min(ceiling, limit - suffix.length));
  return { role, ceiling: visible.length, persona: visible + suffix };
}

export function dialogPersona(persona, preference) {
  return dialogPersonaSnapshot(persona, preference).persona;
}
