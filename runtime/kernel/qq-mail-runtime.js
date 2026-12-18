// Optional local peer. Never search parent installations, other checkouts,
// NODE_PATH or a directory chosen by the requesting QQ message.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../../', import.meta.url));
export const qqImapVersion = '2.12.2';
const missing = () => new Error('本机需要兼容的 QQ 邮箱组件，请核对工作台指南。');

function localEntry() {
  const home = fs.realpathSync(root);
  const folder = path.join(home, 'node_modules', 'imapflow');
  const entry = path.join(folder, 'dist', 'cjs', 'imap-flow.js');
  const manifest = path.join(folder, 'package.json');
  if (fs.realpathSync(folder) !== folder || fs.realpathSync(entry) !== entry ||
      fs.realpathSync(manifest) !== manifest || !fs.lstatSync(entry).isFile() ||
      !fs.lstatSync(manifest).isFile() || fs.statSync(manifest).size > 65536) throw missing();
  const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (data.name !== 'imapflow' || data.version !== qqImapVersion || data.main !== './dist/cjs/imap-flow.js') throw missing();
  return entry;
}

// The inventory must never execute the mail client or contact the provider.
export function qqMailAvailable() {
  try { return !!localEntry(); } catch { return false; }
}

export function loadQqImap() {
  try {
    const { ImapFlow } = here(localEntry());
    if (typeof ImapFlow === 'function') return ImapFlow;
  } catch { /* No local paths or dependency errors in user-facing replies. */ }
  throw missing();
}
