import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import iconv from '../../../../xi-a2/node_modules/iconv-lite/lib/index.js';
import {safeWorkroomPath,DEFAULT_LIMITS} from '../../../../../companion/workroom.mjs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function receive(room, scope, inbox, {name,size,encoding='utf8'}) {
  safeWorkroomPath(name);
  if (name !== path.basename(name) || !/\.(txt|md)$/.test(name)) throw Error('receive: filename');
  if (!Number.isSafeInteger(size) || size < 0 || size > DEFAULT_LIMITS.fileBytes) throw Error('receive: size');
  const source = path.join(fs.realpathSync(inbox),name);
  if (fs.realpathSync(source) !== source || !fs.lstatSync(source).isFile()) throw Error('receive: outside inbox');
  const fd = fs.openSync(source,'r');
  let bytes;
  try {
    if (fs.fstatSync(fd).nlink !== 1) throw Error('receive: linked file');
    bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = fs.readSync(fd,bytes,length,Math.min(4096,bytes.length-length));
      if (!n) break;
      length += n;
    }
    if (length !== size) throw Error('receive: length mismatch');
    bytes = bytes.subarray(0,size);
  } finally { fs.closeSync(fd); }
  return receiveBytes(room,scope,bytes,{name,encoding});
}

export function receiveBytes(room,scope,bytes,{name,encoding}) {
  safeWorkroomPath(name);
  if (!Buffer.isBuffer(bytes) || bytes.length>DEFAULT_LIMITS.fileBytes ||
      name!==path.basename(name) || !/\.(txt|md)$/.test(name)) throw Error('receive: invalid document');
  if (!['utf8','gbk'].includes(encoding)) throw Error('decode: unknown encoding');
  const text = iconv.decode(bytes,encoding,{stripBOM:false});
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) || !iconv.encode(text,encoding).equals(bytes)) throw Error('decode: invalid text');
  const project = room.create(scope,{title:name,files:{[name]:text}});
  return {id:project.project_id,name,encoding,originalSha256:digest(bytes)};
}

export function readAll(room,scope,document,version) {
  let offset = 0, text = '';
  do {
    const page = room.read(scope,document.id,document.name,version,{offset,limit:2048});
    text += page.text;
    offset = page.next_offset;
    if (offset === null && text.length !== page.total_characters) throw Error('read: incomplete');
  } while (offset !== null);
  return text;
}

export async function deliver({room,scope,document,version,route,allowedRoute,journal,send}) {
  if (route !== allowedRoute || route !== scope.kind+'-'+scope.id) throw Error('send: route denied');
  const text = readAll(room,scope,document,version);
  const bytes = iconv.encode(text,document.encoding);
  if (iconv.decode(bytes,document.encoding,{stripBOM:false}) !== text) throw Error('encode: unrepresentable');
  const key = digest(JSON.stringify([document.id,version,route]));
  const lock = path.join(journal,key+'.pending');
  fs.writeFileSync(lock,JSON.stringify({route,version,sha256:digest(bytes)}),{flag:'wx'});
  const receipt = await send({route,name:document.name,bytes});
  if (!receipt?.messageId || (receipt.sha256 !== undefined && receipt.sha256 !== digest(bytes))) throw Error('send: delivery uncertain');
  fs.writeFileSync(path.join(journal,key+'.json'),JSON.stringify(receipt),{flag:'wx'});
  return receipt;
}
