import {tiebaPageRequest,readingPageNumber} from './tieba-reading.mjs';
const linkPattern = /https?:\/\/[^\s<>"「」『』，。；！？）]+/gi;
const followPattern = /刚才|刚刚|那条|那篇|那段|那个人|那位|那句|那个|这点|为什么|为啥|哪一|哪句|哪里|你觉得|感兴趣|有意思|说说|接着|继续|下一页|上一页|续读|台词|字幕|楼主|楼中楼|评论里|谁回|回了谁|字幕里/;
function platform(url) {
  if(url.protocol!=='https:' || url.username || url.password || url.port)return null;
  if(url.hostname==='b23.tv' && /^\/[A-Za-z0-9_-]+\/?$/.test(url.pathname))return 'bili';
  if(['www.bilibili.com','m.bilibili.com','bilibili.com'].includes(url.hostname) && /^\/video\/BV[a-zA-Z0-9]{10}\/?$/.test(url.pathname))return 'bili';
  if(url.hostname==='tieba.baidu.com' && /^\/p\/\d+\/?$/.test(url.pathname))return 'tieba';
  return null;
}

function requestedEpisode(text, current) {
  const match=/^(?:那|那么)?\s*(?:请)?(?:换到|切到|看看|看一下|看|跳到|回到)?\s*(?:第\s*([\d一二两三四五六七八九十百]+)\s*(?:集|[pP])|[pP]\s*(\d+)|(上|下)一?集)(?=\s|[呢吧呀啊，。！？?！、]|的|叫|讲|说|是什么|$)/u.exec(text.trim());
  if (!match) return null;
  return match[3] ? current + (match[3] === '上' ? -1 : 1) : readingPageNumber(match[1] ?? match[2]);
}
// Only bypass discussion for a standalone literal-excerpt request.
function subtitleExcerpt(request, rows) {
  if (!rows?.length || !request) return null;
  const instruction = request.replace(linkPattern, '').trim();
  const match = /^(?:请?(?:看|读)(?:一下|看)?字幕[，,。\s]*)?(?:这页和后续每一页都|每一?页(?:都)?|本页|这页)?(?:请)?只(?:引用|摘录|输出)(?:本页|这页)?(?:最前面|开头|前)([1-9]\d?|[一二两三四五六七八九十])行(?:字幕)?(?:原文)?[。！!\s]*$/u.exec(instruction);
  if (!match) return null;
  const numeral = match[1].replace('两','二');
  const count = Number(numeral) || '一二三四五六七八九十'.indexOf(numeral)+1;
  return rows.slice(0,count).map(row=>row.text).join('\n');
}
export function createPlatformReading({readBili,readTieba,readFrames,discuss,persona}) {
  const sessions=new Map();
  const controller=new AbortController();
  async function route(session,id,text) {
    const links=text.match(linkPattern)??[];
    const previous=sessions.get(session);
    let url,kind;
    if(links.length===1){try{url=new URL(links[0]);kind=platform(url);}catch{}}
    const episode = !links.length && previous?.kind==='bili' && previous.passage.bvid
      ? requestedEpisode(text,previous.passage.page) : null;
    if (episode !== null) {
      if (!Number.isSafeInteger(episode) || episode<1 || episode>100) return '分集编号的读取范围是 1 到 100。';
      url=new URL(previous.url);
      url.searchParams.set('p',String(episode));
      kind='bili';
    }
    const wantsFrames = /画面(?:里|中|上|有|是|显示|出现)|(?:看看|描述|看一下|截取)(?:视频)?画面|取帧/u.test(text) &&
      !/(?:不要|不用|别)(?:再)?(?:看|取|截|分析|描述)(?:视频)?(?:帧|画面)/u.test(text);
    const mediaFollow = previous?.kind === 'bili' && /(?:视频|画面)(?:里|中)|背景(?:音[乐效]|声)|听到.{0,8}(?:配乐|音效|旁白)/u.test(text);
    const tiebaPage=previous?.kind==='tieba' && tiebaPageRequest(text);
    const episodeFollow=previous?.kind==='bili' && /(?:这|那)(?:一)?(?:集|个分\s*[Pp])(?:的?(?:标题|名称|名字|内容|分集名)|叫(?:什么|啥))|(?:这是|刚才是)第几(?:集|\s*[Pp])/u.test(text);
    const requestedThread = !links.length && previous?.kind==='bili' &&
      /^(?:请)?(?:帮我)?(?:展开|打开|读一下|看看|看一下|读|看)?第\s*([\d一二两三四五六七八九十]+)\s*条(?:顶层)?评论(?:下(?:面)?)?的?(?:回复|楼中楼)/u.exec(text.trim());
    const threadIndex = requestedThread ? readingPageNumber(requestedThread[1]) : null;
    const floorAuthorFollow = previous?.kind==='tieba' && /(?:这|那)(?:一)?(?:楼|层)(?:是)?谁(?:说|写|发|回)的/u.test(text);
    const follow=episode===null && !links.length && previous && (requestedThread || followPattern.test(text) || (previous.kind==='bili' && wantsFrames) || mediaFollow || tiebaPage || floorAuthorFollow || episodeFollow);
    if(!kind && !follow){sessions.delete(session);return null;}
    if(follow){url=new URL(previous.url);kind=previous.kind;}
    const read=kind==='bili'?readBili:readTieba;
    const keepTiebaPage = follow && kind==='tieba' && previous.passage.status==='page-read';
    let passage;
    try{
      const nextSubtitle = follow && kind==='bili' && previous.passage.subtitle?.length &&
        /^(?:继续|接着)(?:吧)?[。！!]?$/u.test(text.trim());
      const readText = nextSubtitle ? '下一页' : text;
      const fetchMore=requestedThread || tiebaPage || /下一页|上一页|续读|接着读|继续读|楼中楼|再查|再读|再看看/.test(readText);
      const needsSubtitle=follow && kind==='bili' && /字幕|台词/.test(text) && !previous.passage.subtitle_status;
      passage=follow && !fetchMore && !needsSubtitle ? previous.passage : await read({url:url.href,text:readText,threadIndex,previous:follow?previous.passage:null});
    }catch{if(!keepTiebaPage && episode===null)sessions.delete(session);return '这次读取来源失败了。';}
    if(requestedThread && passage?.status==='thread-unavailable')return passage.reason==='root-not-found' ? '这页没读到那条顶层评论。' : '这次没能读取这条评论下的回复。';
    if(episode!==null && (!passage || passage.page!==episode || passage.bvid!==previous.passage.bvid))return '这次没读到第'+episode+'集。';
    if(!passage){if(!keepTiebaPage)sessions.delete(session);return '这次没有读到可引用的内容。';}
    if(kind==='tieba' && passage.status!=='page-read' && passage.status!=='end-of-thread'){
      if(!keepTiebaPage)sessions.delete(session);
      return '这次没读到请求的贴吧页。';
    }
    if(kind==='tieba' && !follow)sessions.delete(session);
    if(url.hostname==='b23.tv' && passage.bvid && passage.url)url=new URL(passage.url);
    const subtitleTurn = kind==='bili' && passage.subtitle?.length;
    const navigationOnly = /^(?:继续|接着|下一页|上一页|续读)(?:吧)?[。！!]?$/u.test(text.trim());
    if (kind==='bili' && navigationOnly && passage.status==='end-of-thread') {
      if (passage.reason==='subtitle-ended') return '字幕已经读完啦。';
      if (passage.reason==='first-subtitle-page') return '已经是第一页字幕啦。';
      if (passage.reason==='available-excerpt-ended') return '目前能读到的字幕就到这里了。';
      return '这次没能读到那一页字幕。';
    }
    const setsReadingRequest = !follow || (!navigationOnly && /字幕|台词|每页|每一页|引用|摘录|概括|总结|翻译/u.test(text));
    const readingRequest = subtitleTurn && (setsReadingRequest ? text.slice(0,1600) : previous?.readingRequest);
    if(passage.status!=='end-of-thread'){sessions.delete(session);sessions.set(session,{url:url.href,kind,passage,readingRequest});}
    if(sessions.size>256)sessions.delete(sessions.keys().next().value);
    const context = follow && previous.lastReply ? {...passage, previous_assistant_reply_for_reference_only: previous.lastReply} : passage;
    const question = follow && navigationOnly && readingRequest ? `沿用我的上一条阅读要求：${readingRequest}\n当前请求：${text}` : text;
    const excerpt = kind==='bili' ? subtitleExcerpt(navigationOnly ? readingRequest : text, passage.subtitle) : null;
    let sample;
    if (!excerpt && kind === 'bili' && wantsFrames && readFrames && passage.bvid) {
      try {
        const result = await readFrames({video:url.href,page:Number(url.searchParams.get('p') || 1)});
        if (result?.status === 'ok') sample = result;
      } catch { /* The text evidence is still available. */ }
    }
    const reply = excerpt ?? await discuss({text:question,args:{url:url.href},passage:context,sample,persona:String(persona?.()??'').slice(0,18000),platform:kind},controller.signal);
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


