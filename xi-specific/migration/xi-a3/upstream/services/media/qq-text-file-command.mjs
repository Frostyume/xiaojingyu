import fs from 'node:fs';
import path from 'node:path';
import {Workroom} from '../../../../../companion/workroom.mjs';
import {receiveBytes,readAll,deliver,digest} from './qq-text-workroom.mjs';

function data(reply) {
  if (reply?.status !== 'ok' || reply.retcode !== 0 || !reply.data) throw Error('gateway: unconfirmed response');
  return reply.data;
}

export function fileEditFeedback(error) {
  if (error?.code === 'EEXIST') return null;
  const reason = error?.message ?? '';
  if (reason.startsWith('command:')) return '请引用要修改的文件，发送 /附件编辑 utf8 原文 => 新文。GBK 文件请把 utf8 换成 gbk。';
  if (reason.includes('source scope mismatch') || reason.includes('one file') || reason.includes('one attachment'))
    return '请在当前会话里引用你自己发的一份文本附件。';
  if (reason.includes('file metadata') || reason.includes('attachment name')) return '请使用 32 KiB 以内的 .txt 或 .md 文件。';
  if (reason.startsWith('decode:')) return '文件内容与指定的文本编码不符，请核对原文件编码后重新发送命令。';
  if (reason.startsWith('encode:')) return '新文字里有原编码无法保存的字符。请调整新文字，或先将原文件另存为 UTF-8。';
  if (reason.startsWith('edit:')) return '请选取在原文中恰好出现一次的文字，再发送替换命令。';
  if (reason.startsWith('send:')) return '附件上传结果尚未确认。请先查看当前会话的文件记录，避免重复上传。';
  return '这次附件编辑没有完成。请核对原文件，引用它重新发送命令。';
}

// Called only after the bridge's admission and peer checks for an owner message.
export async function handleFileCommand({scope,event,bot,owner,root,db,assertAllowed,fetchFile=fetch}) {
  const segments=event.message;
  if (!Array.isArray(segments) || String(event.user_id)!==String(owner)) return null;
  const command=segments.filter(s=>s.type==='text').map(s=>s.data.text).join('').trim();
  if (!command.startsWith('/附件编辑 ')) return null;
  const match=/^\/附件编辑 (utf8|gbk) (.+?) => (.+)$/u.exec(command);
  if (!match) throw Error('command: use /附件编辑 utf8 原文 => 新文');
  assertAllowed();
  let files=segments.filter(s=>s.type==='file');
  if (!files.length) {
    const refs=segments.filter(s=>s.type==='reply');
    if (refs.length!==1 || !/^-?\d+$/.test(String(refs[0].data.id))) throw Error('receive: reply to one file');
    const msg=data(await bot.request('get_msg',{message_id:refs[0].data.id}));
    if (msg.message_type!==scope.kind || String(msg.group_id??msg.user_id??msg.sender?.user_id)!==scope.id ||
      String(msg.sender?.user_id??msg.user_id)!==String(owner) || String(msg.message_id)!==String(refs[0].data.id)) throw Error('receive: source scope mismatch');
    files=msg.message.filter(s=>s.type==='file');
  }
  if (files.length!==1) throw Error('receive: one attachment required');
  const file=files[0].data;
  const size=Number(file.file_size??file.size);
  if (!file.file_id || !Number.isSafeInteger(size) || size<0 || size>32768) throw Error('receive: file metadata');
  assertAllowed();
  if (!/^-?\d+$/.test(String(event.message_id))) throw Error('receive: missing source ID');
  const key=digest(JSON.stringify([scope.kind,scope.id,String(event.message_id)]));
  const attempt=path.join(root,key);
  fs.mkdirSync(attempt);
  const room=new Workroom(db);
  try {
    const name=String(file.name??file.file??'');
    if (!/^[^\\/:*?"<>|\x00-\x1f]{1,90}\.(txt|md)$/iu.test(name)) throw Error('receive: invalid attachment name');
    const internalName='original.'+path.extname(name).slice(1).toLowerCase();
    const target = scope.kind==='group' ? {group_id:Number(scope.id)} : {user_id:Number(scope.id)};
    const locator=data(await bot.request('get_'+scope.kind+'_file_url',{
      ...target,file_id:file.file_id,...(scope.kind==='group'?{busid:file.busid??102}:{file_hash:file.file_hash??''})
    }));
    const url=new URL(locator.url);
    if (url.protocol!=='https:' || url.username || url.password || url.port ||
        !/(?:^|\.)qq\.com$/i.test(url.hostname)) throw Error('receive: unsupported QQ download host');
    assertAllowed();
    const response=await fetchFile(url,{redirect:'error',signal:AbortSignal.timeout(15000),credentials:'omit'});
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw Error('receive: download failed');
    }
    const bytes=Buffer.alloc(size);
    let length=0;
    for await (const chunk of response.body) {
      if (chunk.length>size-length) throw Error('receive: length mismatch');
      bytes.set(chunk,length);
      length+=chunk.length;
    }
    if (length!==size) throw Error('receive: length mismatch');
    assertAllowed();
    const document=receiveBytes(room,scope,bytes,{name:internalName,encoding:match[1]});
    const original=readAll(room,scope,document,1);
    const index=original.indexOf(match[2]);
    if(index<0 || original.indexOf(match[2],index+1)>=0) throw Error('edit: source must occur once');
    room.write(scope,document.id,1,[{path:document.name,text:original.slice(0,index)+match[3]+original.slice(index+match[2].length)}]);
    fs.writeFileSync(path.join(attempt,'project.json'),JSON.stringify(document));
    const route=scope.kind+'-'+scope.id;
    return await deliver({room,scope,document,route,allowedRoute:route,version:2,journal:attempt,send:async ({bytes})=>{
      assertAllowed();
      try {
      const response=data(await bot.request('upload_'+scope.kind+'_file',{
        ...target,file:'base64://'+bytes.toString('base64'),name,upload_file:true
      }));
      if (Number.isSafeInteger(response.message_id) && response.message_id) return {messageId:response.message_id};
      if (!response.file_id) throw Error('send: delivery uncertain');
      fs.writeFileSync(path.join(attempt,'upload.json'),JSON.stringify({fileId:response.file_id,route}),{flag:'wx'});
      assertAllowed();
      const action=scope.kind==='group'?'get_group_msg_history':'get_friend_msg_history';
      const history=data(await bot.request(action,{...target,count:20}));
      const hits=history.messages.filter(m=>String(m.sender?.user_id??m.user_id)===String(event.self_id) &&
        m.message_type===scope.kind && (scope.kind!=='group'||String(m.group_id)===scope.id) &&
        Array.isArray(m.message) && m.message.some(s=>s.type==='file' && s.data?.file_id===response.file_id));
      if (!event.self_id || hits.length!==1 || !Number.isSafeInteger(hits[0].message_id) || !hits[0].message_id)
        throw Error('send: uploaded file has no confirmed message ID');
      return {messageId:hits[0].message_id,fileId:response.file_id};
      } catch (cause) {
        throw new Error('send: delivery uncertain',{cause});
      }
    }});
  } finally {room.close();}
}
