import {privateDiscussionSource} from '../../services/persona/private-discussion.mjs';
import {sharedBeforeReading} from './shared-reading-source.mjs';
import {createHash} from 'node:crypto';

const HOUR = 3600000;
const ENDING = /[。！？!~～]+$/u;
function pauseDuration(message) {
  const text = String(message?.plain || message?.text || '').trim().replace(ENDING, '');
  if (/^(?:我)?(?:先|现在)?(?:去睡了|要睡了|睡了|晚安)(?:啦|了|呀)?$/u.test(text)) return 8 * HOUR;
  if (/^(?:我)?(?:现在|这会儿|暂时)?(?:在忙|有点忙|在开会)(?:呢|着)?(?:[，,](?:晚点聊|回头聊|先别发))?$/u.test(text) ||
      /^(?:先|暂时)(?:别|不要)(?:主动找我|主动分享|主动发消息|打扰我|发消息|发)$/u.test(text)) return 2 * HOUR;
  return 0;
}
export function privatePauseInstruction(message) {
  if (message?.isSelf !== false || message.quoted || message.hasForward || message.kind === 'poke') return null;
  const text=String(message.plain || message.text || '').trim().replace(/[。！!]$/u,'');
  if (/^(?:以后)?(?:不要|别)(?:再)?(?:给我)?(?:主动发消息|主动分享|主动联系我|主动找我)$/u.test(text)) return true;
  if (/^(?:现在|以后)?(?:可以|恢复)(?:给我)?(?:主动发消息|主动分享|主动联系我|主动找我)$/u.test(text)) return false;
  return null;
}
const normalizeTopic = text => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
// Check each Latin or numeric edge independently; Han text has no such delimiter.
function topicMatcher(topic) {
  const key = normalizeTopic(topic);
  const word = /[a-z0-9]/u;
  return title => {
    const text = normalizeTopic(title);
    for (let i = text.indexOf(key); i !== -1; i = text.indexOf(key, i + 1)) {
      const left = word.test(key[0]) && word.test(text[i - 1] ?? '');
      const right = word.test(key.at(-1)) && word.test(text[i + key.length] ?? '');
      if (!left && !right) return true;
    }
    return false;
  };
}
// Accept first-person declarations with an explicit positive or negative predicate.
function topicOpinion(raw) {
  const text = raw.trim();
  if (!text || /[“”「」『』"？?]|(?:他说|她说|别人说|比如|假如|转述)/u.test(text)) return null;
  const direct = /^我(?:现在|已经|最近|一直)?(?:也|又|就)?(?:特别|挺|很)?(没那么喜欢|不再喜欢|不太喜欢|不喜欢|喜欢|在研究|在学|迷上了)(\p{Script=Han}|[\p{Script=Han}A-Za-z0-9· -]{2,24}?)了?$/u.exec(text);
  if (direct) return {topic: direct[2].trim(), positive: !/^[不没]/u.test(direct[1])};
  const interest = /^我(?:现在|已经|最近)?对(\p{Script=Han}|[\p{Script=Han}A-Za-z0-9· -]{2,24}?)(?:也|又)?((?:特别|挺|很)?感兴趣|没那么感兴趣|不太感兴趣|不感兴趣|没有兴趣|没兴趣)了?$/u.exec(text);
  if (!interest) return null;
  return {topic: interest[1].trim(), positive: !/^(?:不|没)/u.test(interest[2])};
}

export function privateDiscoveryGate({key, guardians, allowed, state, quiet, idleMs, now, contactOpen}) {
  if (!key.startsWith('private:') || !guardians.map(String).includes(key.slice(8))) return 'other';
  if (!allowed || quiet || !contactOpen || !state.lastIncomingAt ||
      now - state.lastIncomingAt < idleMs || Date.parse(state.wakeConfig?.sleepUntil || '') > now ||
      state.privateDiscoveryAt >= state.lastIncomingAt) return 'silent';
  const own = (state.recentMessages || []).filter(m => m?.isSelf === false &&
    String(m.userId) === key.slice(8) && m.kind !== 'poke' && !m.quoted && !m.hasForward);
  const latestControl = own.map(privatePauseInstruction).filter(v => v !== null).at(-1);
  if ((latestControl ?? state.privateDiscoveryPaused) === true) return 'silent';
  const latest = own.at(-1);
  const age = now - Number(latest?.time);
  if (age >= 0 && age < pauseDuration(latest)) return 'silent';
  return 'available';
}

function verifiedDiscussionQuote(note) {
  const source = privateDiscussionSource(note.url);
  const discussion = note.discussion, pin = note.selectedSource;
  if (!source || !pin || source.platform !== discussion?.platform || source.id !== discussion.id ||
      discussion.page !== (source.page ?? 1) || !Array.isArray(discussion.rows)) return '';
  const bili = source.platform === 'bilibili';
  if (typeof pin.row !== 'string' || !/^[1-9]\d{0,19}$/u.test(pin.row) || note.coverage !== (bili ? 'public-comment-sample' : 'public-floor-sample') ||
      typeof pin.quote !== 'string' || pin.quote.length < 2 || pin.quote.length > 36 ||
      typeof pin.author !== 'string' || !pin.author || typeof note.reaction !== 'string' || !note.reaction.includes(pin.quote)) return '';
  return discussion.rows.some(row => row && String(bili ? row.id : row.floor) === pin.row &&
    row.author === pin.author && typeof row.text === 'string' && row.text.includes(pin.quote)) ? pin.quote : '';
}

export function articleReadingExcerpt(note) {
  const page = note.article;
  if (note.coverage !== 'public-article-passage' || !page || !/^https:\/\//i.test(note.url) ||
      !/^[a-f0-9]{64}$/.test(page.revision) || typeof page.quote !== 'string' ||
      page.quote.length < 2 || page.quote.length > 80 ||
      ![page.start,page.end,page.length,page.quoteStart].every(Number.isSafeInteger) ||
      page.start < 0 || page.end > page.length || page.end - page.start > 1800 ||
      page.quoteStart < page.start || page.quoteStart + page.quote.length > page.end) return null;
  return {quote:page.quote, quoteStart:page.quoteStart, start:page.start, end:page.end, length:page.length, revision:page.revision};
}

function normalizedDiscoveryUrl(raw) {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username || url.password || !['https:', 'http:'].includes(url.protocol)) return null;
  url.hash = '';
  for (const param of [...url.searchParams.keys()]) {
    if (/^utm_/i.test(param) || param === 'spm_id_from') url.searchParams.delete(param);
  }
  return url.href;
}

export function choosePrivateDiscovery(key, state, cache, now, notes = [], ownerAudience = false) {
  const fresh = cache?.fetchedAt > 0 && now >= cache.fetchedAt && now - cache.fetchedAt <= 2*HOUR;
  const questions = [];
  const subscriptions = new Map();
  const declined = new Set();
  const topics = new Map();
  const senderMessages = (state.recentMessages || []).filter(m =>
    m?.isSelf === false && String(m.userId) === key.slice(8) && !m.quoted && !m.hasForward &&
    m.kind !== 'poke' && m.time > 0 && now >= m.time && now - m.time <= 7*24*HOUR);
  senderMessages.sort((a,b) => Number(a.time) - Number(b.time));
  for (const m of senderMessages.slice(-60)) {
    const text=String(m.plain || m.text || '');
    if (/[“”「」『』"\r\n]|(?:他说|她说|别人说|比如|假如|转述)/u.test(text)) continue;
    const request = /^(?:以后)?(?:看到|读到)关于([\p{L}\p{N}· -]{2,24}?)的(帖子|视频)[，,]?\s*(记得|就|别再|不要再|不用再)发给我([。！!？?]?)$/u.exec(text.trim());
    if (request) {
      if (/[？?]/u.test(request[4])) continue;
      const platform = request[2] === '帖子' ? 'tieba' : 'bilibili';
      const topic = normalizeTopic(request[1]);
      subscriptions.set(platform + ':' + topic, {platform, topic, wanted:['记得','就'].includes(request[3])});
      continue;
    }
    if (now - m.time <= 24*HOUR &&
        !/(?:不想|不要|别发|别再|不感兴趣|并非|不是|你问|他问|她问|别人问|举例|难道|何必|谁在乎)/u.test(text))
      questions.push(text.trim());
    for (const clause of text.split(/[，,。！!、；;]/u)) {
      const opinion = topicOpinion(clause);
      if (!opinion?.topic || /(?:不是|不再|不太|不了解|不感兴趣)/u.test(opinion.topic)) continue;
      const name = normalizeTopic(opinion.topic);
      if (opinion.positive) {topics.set(name, opinion.topic);declined.delete(name);}
      else {topics.delete(name);declined.add(name);}
    }
  }
  const readings = notes.filter(n => n && n.at > 0 && n.at <= now && now-n.at<=48*HOUR &&
      typeof n.title==='string' && typeof n.url==='string' && Array.isArray(n.topics) && typeof n.evidence==='string' && (n.evidence.length>=2 ||
        (ownerAudience && n.matchBasis==='search-and-text' && n.topics.length===1 &&
         n.topics[0]===n.evidence && /^\p{Script=Han}$/u.test(n.evidence))) &&
      (String(n.title).includes(n.evidence)||String(n.summary||'').includes(n.evidence)));
  let selfChosen = null;
  const lastKeptAt = new Map();
  for (const note of readings) {
    if (note.ownerOffer !== 'keep') continue;
    const url = normalizedDiscoveryUrl(note.url);
    lastKeptAt.set(url, Math.max(lastKeptAt.get(url) ?? 0, note.at));
  }
  for (const item of [...readings, ...(fresh && Array.isArray(cache.candidates)?cache.candidates:[])]) {
    if (!item?.title || !item.source || !/^https?:\/\//i.test(item.url) || item.url.length > 512) continue;
    const isReading = readings.includes(item);
    const article = isReading ? articleReadingExcerpt(item) : null;
    const quote = article?.quote ?? (isReading ? verifiedDiscussionQuote(item) : '');
    const relevant = topic => {
      const matches = topicMatcher(topic);
      return matches(item.title) || (isReading && (matches(item.evidence) || matches(quote)));
    };
    if ([...declined].some(relevant)) continue;
    const platform = privateDiscussionSource(item.url)?.platform;
    const requests = [...subscriptions.values()].filter(r => r.platform === platform && relevant(r.topic));
    if (requests.some(r => !r.wanted)) continue;
    let topic = [...topics.values()].find(t => t.length >= 2 && relevant(t));
    let basis='declared-interest';
    if (!topic && isReading && requests.length) {
      topic=requests[0].topic;
      basis='requested-reading';
    }
    if (!topic && isReading) {
      topic=item.topics.find(t=>typeof t==='string' && t.length>=2 && !declined.has(normalizeTopic(t)) &&
        relevant(t) && questions.some(q => {
          if (/[？?]$/u.test(q)) return topicMatcher(t)(q);
          const question = normalizeTopic(q).replace(/^(?:我想问问|我想知道|请问|你知道|我?想问一下)\s*/u, '');
          const subject = normalizeTopic(t);
          const sourceRequest = /^(有没有|有)(?:关于)?(.+?)(?:相关)?的(?:视频|文章|帖子|资料)(吗)?[。！!]?$/u.exec(question);
          if (sourceRequest && (sourceRequest[1] === '有没有' || sourceRequest[3]) &&
              sourceRequest[2].trim() === subject) return true;
          if (!question.startsWith(subject)) return false;
          const predicate = question.slice(subject.length).trim();
          return /^(?:怎么|怎样|如何|为何|为什么|是怎么|是怎样|会不会|能不能|有没有)[^，,。；;！!]{1,32}[。！!]?$/u.test(predicate) ||
            /^(?:会|能|是|有)[^，,。；;！!？?]{1,24}吗[。！!]?$/u.test(predicate);
        }));
      basis='recent-question';
    }
    if (!topic && isReading && sharedBeforeReading(state,key,item,now)) {
      topic=item.topics.find(t=>typeof t==='string' && normalizeTopic(t).length>=2 && relevant(t));
      basis='shared-source';
    }
    if (!topic && ownerAudience && isReading && quote && item.ownerOffer==='consider-owner' &&
        typeof item.reaction==='string' && item.reaction.trim()) {
      topic=item.topics.find(t=>typeof t==='string' && (t.length>=2 ||
        (item.matchBasis==='search-and-text' && item.topics.length===1 && /^\p{Script=Han}$/u.test(t))) && relevant(t));
      basis='self-chosen';
    }
    if (isReading && item.evidence.length < 2 && basis !== 'self-chosen') continue;
    if (!topic) continue;
    const canonical = normalizedDiscoveryUrl(item.url);
    if (!canonical) continue;
    const heldAt = lastKeptAt.get(canonical);
    if (heldAt !== undefined && !(ownerAudience && isReading && item.ownerOffer === 'consider-owner' &&
        item.at > heldAt && quote && typeof item.reaction === 'string' && item.reaction.trim())) continue;
    const hash=value=>createHash('sha256').update(value).digest('hex');
    const id=hash(canonical);
    if ((state.privateDiscoverySeen || []).includes(hash(item.url))) continue;
    if ((state.privateDiscoverySeen || []).includes(id)) continue;
    const readingNote = isReading ? {
      ...(article ? {article} : {}),
      coverage: typeof item.coverage === 'string' ? item.coverage.slice(0,60) : '',
      summary: typeof item.summary === 'string' ? item.summary.slice(0,300) : '',
      evidence: item.evidence.slice(0,80),
      reaction: typeof item.reaction === 'string' ? item.reaction.slice(0,220) : ''
    } : null;
    const offer = {id, topic, basis, title:String(item.title).slice(0,160), url:item.url, readingNote};
    if (basis!=='self-chosen') return offer;
    selfChosen ??= offer;
  }
  return selfChosen;
}
const readingEvents = new Set(['recovery', 'decline', 'discovery', 'change', 'observation', 'question']);
const readingFeelings = new Set(['relieved', 'worried', 'delighted', 'surprised', 'curious', 'mixed']);

// The journal stores newest first. Callers can keep prompt previews short while
// looking for an audience across the complete bounded set of recent readings.
function eligibleJournalNotes(journal, now) {
  const notes = Array.isArray(journal?.notes) ? journal.notes.slice(0, 30) : [];
  return notes.filter(note =>
    readingEvents.has(note?.event) && readingFeelings.has(note?.feeling) &&
    Array.isArray(note.topics) && note.topics.some(topic =>
      typeof topic === 'string' && /^(?:\p{Script=Han}|[\p{L}\p{N}· -]{2,30})$/u.test(topic)) &&
    Number.isFinite(note.at) && note.at <= now && now - note.at <= 48 * HOUR);
}
