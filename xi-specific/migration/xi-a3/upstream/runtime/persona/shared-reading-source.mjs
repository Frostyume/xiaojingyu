import {createHash} from 'node:crypto';
import {parseJsonCard} from './rich-card.js';

const WEEK = 7 * 86400000;

function sourceId(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  let key;
  if (['www.bilibili.com','m.bilibili.com','bilibili.com'].includes(url.hostname)) {
    const match = /^\/video\/(BV[a-zA-Z0-9]{10})\/?$/.exec(url.pathname);
    const pages = url.searchParams.getAll('p');
    if (!match || pages.length > 1 || (pages.length && !/^[1-9]\d{0,3}$/.test(pages[0]))) return null;
    key = 'bili:'+match[1]+':'+(pages[0] || '1');
  } else if (url.hostname === 'b23.tv' && /^\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)) {
    // Short links remain distinct until their destination is verified.
    url.hash=''; key=url.href;
  } else if (url.hostname === 'tieba.baidu.com' && /^\/p\/\d+\/?$/.test(url.pathname)) {
    url.hash=''; url.searchParams.delete('utm_source'); key=url.href;
  } else return null;
  return createHash('sha256').update(key).digest('hex');
}

export function rememberSharedCard(state, scope, event, now) {
  if (event.message_type !== 'private' || scope !== 'private:'+event.user_id ||
      String(event.user_id) === String(event.self_id) || !event.message_id ||
      !Array.isArray(event.message) || event.message.length !== 1) return;
  const segment=event.message[0];
  if (segment?.type !== 'json') return;
  const raw=parseJsonCard(segment.data?.data ?? segment.data?.content ?? segment.data)?.url;
  const id=sourceId(raw);
  const at=Number(event.time)*1000;
  if (!id || !Number.isSafeInteger(at) || at<=0 || at>now || now-at>WEEK) return;
  const prior=(state.sharedReadingSources || []).filter(x=>x.scope===scope && x.at<=now && now-x.at<=WEEK);
  if (prior.some(x=>x.id===id && x.at>=at)) return;
  state.sharedReadingSources=[...prior.filter(x=>x.id!==id),{scope,id,at}].sort((a,b)=>a.at-b.at).slice(-32);
  if (new URL(raw).hostname==='b23.tv') return {scope,id,at,url:raw};
}

// Resolve only an accepted, newly observed card through the owned anonymous reader.
export async function resolveSharedShortCard(state, pending, read) {
  if (!pending || typeof read!=='function') return false;
  const current=()=>state.sharedReadingSources?.find(x=>x.scope===pending.scope && x.id===pending.id && x.at===pending.at);
  if (!current()) return false;
  const result=await read(pending.url);
  const meta=typeof result==='string'?JSON.parse(result):result;
  if (meta?.status!=='ok' || !/^BV[a-zA-Z0-9]{10}$/.test(meta.bvid) ||
      !Number.isSafeInteger(meta.page) || meta.page<1 || meta.page>100) return false;
  const record=current();
  if (!record) return false;
  record.videoId=sourceId('https://www.bilibili.com/video/'+meta.bvid+'/?p='+meta.page);
  return true;
}

export function sharedBeforeReading(state, scope, note, now) {
  const id=sourceId(note.url);
  return !!id && note.at<=now && (state.sharedReadingSources || []).some(
    x=>x.scope===scope && (x.id===id || x.videoId===id) && x.at<=note.at && now-x.at<=WEEK);
}
