// Local owner only. No QQ command accepts a path or changes a grant.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfigSnapshot, configSnapshotCurrent } from '../runtime/kernel/config-backup.js';
import { createDocumentLibrary, updateDocumentGrants } from '../runtime/kernel/document-library.js';
import { isHardened } from '../runtime/kernel/state-acl.mjs';

const usage = '用法：npm run files -- grant "文件绝对路径"、list、revoke f_编号 或 revoke-all。';
const root = fileURLToPath(new URL('../', import.meta.url));
const deadline = until => new Date(until).toISOString();

export function documentCommand(args, options = { root, manifest: process.env.WHALE_DOCUMENTS_FILE }) {
  try {
    const [op, value] = args;
    if (!['grant', 'list', 'revoke', 'revoke-all'].includes(op) ||
        args.length !== (op === 'grant' || op === 'revoke' ? 2 : 1)) throw new Error();
    const config = path.join(options.root, 'config.json');
    const st = fs.lstatSync(config);
    const verify = options.verifyPrivate || isHardened;
    if (!st.isFile() || st.nlink !== 1 || st.size > 4 * 1024 * 1024 || !verify(config)) throw new Error();
    const original = readConfigSnapshot(config);
    const { ownerQQ } = JSON.parse(original.bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (!(typeof ownerQQ === 'string' || Number.isSafeInteger(ownerQQ)) || !/^[1-9]\d*$/.test(String(ownerQQ))) throw new Error();
    const owner = 'owner:' + ownerQQ;
    const current = () => configSnapshotCurrent(config, original);
    const settings = { ...options, stateDir: path.join(options.root, 'state') };
    if (op === 'list') {
      const { items } = createDocumentLibrary(settings).snapshot(owner);
      if (!current()) throw new Error();
      return items.length ? items.map(item => [item.id, item.name, '截止 ' + deadline(item.until)].join(' · ')).join('\n')
        : '当前没有有效的文档授权。';
    }
    const entry = updateDocumentGrants(settings, owner, op, value, current);
    if (entry) return '已授权查看文件名、大小和修改时间，编号 ' + entry.id + '，截止 ' + deadline(entry.until) + '。';
    return op === 'revoke' ? '已撤销该文件授权。' : '已撤销当前主人的全部文档授权。';
  } catch {
    throw new Error('操作未能确认。请核对主人配置、文档、清单路径 WHALE_DOCUMENTS_FILE 和权限。');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(documentCommand(process.argv.slice(2))); }
  catch (error) {
    console.error(error.message);
    console.error(usage);
    process.exitCode = 1;
  }
}
