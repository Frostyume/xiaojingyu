const linkPattern = /https?:\/\/[^\s<>"「」『』，。；！？）]+/gi;
const followPattern = /刚才|刚刚|那条|那篇|那段|那个人|那位|那句|那个|这点|为什么|为啥|哪一|哪句|哪里|你觉得|感兴趣|有意思|说说|接着|继续|下一页|上一页|续读|台词|字幕|楼主|楼中楼|评论里|谁回|回了谁|字幕里/;
function platform(url) {
  if(url.protocol!=='https:' || url.username || url.password || url.port)return null;
  if(['www.bilibili.com','m.bilibili.com','bilibili.com'].includes(url.hostname) && /^\/video\/BV[a-zA-Z0-9]{10}\/?$/.test(url.pathname))return 'bili';
  if(url.hostname==='tieba.baidu.com' && /^\/p\/\d+\/?$/.test(url.pathname))return 'tieba';
  return null;
}
export function createPlatformReading({readBili,readTieba,discuss,persona}) {
  const sessions=new Map();
  const controller=new AbortController();
  async function route(session,id,text) {
    const links=text.match(linkPattern)??[];
    const previous=sessions.get(session);
    let url,kind;
    if(links.length===1){try{url=new URL(links[0]);kind=platform(url);}catch{}}
    const follow=!links.length && previous && followPattern.test(text);
    if(!kind && !follow){sessions.delete(session);return null;}
    if(follow){url=new URL(previous.url);kind=previous.kind;}
    const read=kind==='bili'?readBili:readTieba;
    let passage;
    try{
      const fetchMore=/下一页|上一页|续读|接着读|继续读|楼中楼|再查|再读|再看看/.test(text);
      const needsSubtitle=follow && kind==='bili' && /字幕|台词/.test(text) && !previous.passage.subtitle_status;
      passage=follow && !fetchMore && !needsSubtitle ? previous.passage : await read({url:url.href,text,previous:follow?previous.passage:null});
    }catch{sessions.delete(session);return '这次读取来源失败了。';}
    if(!passage){sessions.delete(session);return '这次没有读到可引用的内容。';}
    if(passage.status!=='end-of-thread'){sessions.delete(session);sessions.set(session,{url:url.href,kind,passage});}
    if(sessions.size>256)sessions.delete(sessions.keys().next().value);
    const context = follow && previous.lastReply ? {...passage, previous_assistant_reply_for_reference_only: previous.lastReply} : passage;
    const reply = await discuss({text,args:{url:url.href},passage:context,persona:String(persona?.()??'').slice(0,18000),platform:kind},controller.signal);
    if(typeof reply==='string' && passage.status!=='end-of-thread' && sessions.has(session))sessions.get(session).lastReply=reply.slice(0,1600);
    return reply;
  }
  const receipts=new Map(),tails=new Map();
  function answer(session,id,text){
    const key=JSON.stringify([session,id]),old=receipts.get(key);
    if(old)return old.text===text?old.result:Promise.reject(Error('Conflicting desktop platform request'));
    const prior=tails.get(session)??Promise.resolve();
    const result=prior.then(()=>route(session,id,text));
    const tail=result.catch(()=>{});tails.set(session,tail);
    tail.then(()=>{if(tails.get(session)===tail)tails.delete(session);});
    receipts.set(key,{text,result});
    if(receipts.size>512)receipts.delete(receipts.keys().next().value);
    return result;
  }
  return {answer,close(){controller.abort();sessions.clear();receipts.clear();tails.clear();}};
}


