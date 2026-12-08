import {articleReadingExcerpt} from '../../runtime/persona/private-discovery.mjs';
import {isIP} from 'node:net';
import {createHash} from 'node:crypto';
import {SENSITIVE_RE} from '../../runtime/kernel/sensitive.js';
import {privateDiscussionSource} from './private-discussion.mjs';

// The prefix identifies owner-only display text on subsequent OneBot quote
// and forwarded-message readback. It only suppresses text; it grants no rights.
export const PRIVATE_READING_PREFIX = '〔汐的私记〕\n';
export const PRIVATE_READING_RECEIPT = '汐在本人私聊里讲过自己的一条阅读私记，正文仅向本人展示。';
export function privateReadingPreview(text) {
  return text.replace(/\r\n/g, '\n').includes(PRIVATE_READING_PREFIX) ? '〔阅读私记展示，正文省略〕' : text;
}

export function readingWindow(question, now = Date.now()) {
  if (typeof question !== 'string' || question.length > 90) return null;
  question = question.replace(/^(昨晚|昨天晚上|昨天|今天|今早|最近|这两天)(你|小汐|汐汐?)/u, (_, when) => '你' + when);
  const match = /^(?:小?汐汐?[，、 ]*)?(?:你|汐汐?)(昨晚|昨天晚上|昨天|今天|今早|最近|这两天)(?:自己|独自|偷偷|都|又|在|有没有|有|去)*[\s]*(?:研究|探索|读|看|刷|翻|发现)(?:了|过|到|到过|到了)?(?:些|点|什么|啥|哪些|有趣的|好玩的|好看的|新鲜的|东西|内容|发现|帖子|视频|文章|呀|吗|呢|啊|嘛|鸭|啦|呀)*[？?！!。~～]*$/u.exec(question);
  if (!match || !/(?:什么|啥|哪些|有没有|吗|[？?])/u.test(question)) return null;
  const hour = 3600000, day = 24 * hour;
  const midnight = Math.floor((now + 8 * hour) / day) * day - 8 * hour;
  const when = match[1];
  if (['昨晚','昨天晚上'].includes(when)) return [midnight - 6 * hour, Math.min(midnight + 6 * hour, now + 1)];
  if (when === '昨天') return [midnight - day, midnight];
  if (when === '今早') return [midnight, Math.min(midnight + 12 * hour, now + 1)];
  return [when === '今天' ? midnight : now - 2 * day, now + 1];
}

function displayText(value, limit) {
  if (typeof value !== 'string' || value.length > limit || SENSITIVE_RE.test(value) ||
      /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]|https?:\/\/|\[CQ:/iu.test(value)) return '';
  return value.trim();
}

const pageLabel = page => page === 1 ? '第一页' : '第' + page + '页';

function formatNote(note) {
  let url;
  try { url = new URL(note.url); } catch { return ''; }
  const source = note.source;
  // The RSS collector records the feed host with one leading "www." stripped
  // while the article URL may keep it; accept only that exact equivalence.
  const nakedHost = url.hostname.startsWith('www.') ? url.hostname.slice(4) : url.hostname;
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      !url.hostname.includes('.') || isIP(url.hostname) || /\.(?:local|localhost|internal|lan|test|invalid)$/iu.test(url.hostname) ||
      !(['web','rss','s16','bilibili','tieba'].includes(source) || source === url.hostname || source === nakedHost)) return '';
  const title = displayText(note.title, 200), thought = displayText(note.reaction, 220);
  if (!title || !thought) return '';
  let scope;
  if (note.coverage === 'public-comment-sample' || note.coverage === 'public-floor-sample') {
    const discussion = note.discussion, bili = note.coverage === 'public-comment-sample';
    const target = privateDiscussionSource(url);
    if (!target || target.id !== discussion?.id || discussion.page !== (target.page ?? 1) ||
        target.platform !== discussion.platform || target.platform !== (bili ? 'bilibili' : 'tieba')) return '';
    const pin = note.selectedSource;
    if (!pin || !Array.isArray(discussion.rows) || !discussion.rows.some(row => String(row?.id ?? row?.floor) === pin.row &&
        row.author === pin.author && typeof pin.quote === 'string' && pin.quote.length >= 2 &&
        typeof row.text === 'string' && row.text.includes(pin.quote)) || !thought.includes(pin.quote)) return '';
    scope = bili ? '我翻到《' + title + '》底下的评论，' : '我翻到《' + title + '》' + pageLabel(discussion.page) + '的回帖，';
  } else if (note.coverage === 'public-article-passage') {
    const page = articleReadingExcerpt(note);
    const quote = displayText(page?.quote, 80);
    if (!quote) return '';
    scope = '我读了《' + title + '》的一段正文，记下了「' + quote + '」。';
  } else {
    if (!['title-only','title-and-snippet'].includes(note.coverage)) return '';
    // Old title-only notes sometimes claim to have watched or listened. Quoting
    // those thoughts verbatim would contradict their recorded evidence.
    if (/(?:我|刚|已经|亲自|亲眼|亲耳)(?:看完|看见|听到|听完|听见|观看)|画面里|视频里|原文里/u.test(thought)) return '';
    scope = '我翻到《' + title + '》，当时只读了' + (note.coverage === 'title-only' ? '标题' : '标题和搜索摘要') + '。';
  }
  return scope + thought;
}

const readingOrigin = note => createHash('sha256').update(JSON.stringify(note)).digest('hex');

export function selectPrivateReading(journal, window) {
  const {notes = []} = journal;
  for (const note of [...notes].filter(n => Number.isFinite(n?.at) && n.at >= window[0] && n.at < window[1]).sort((a,b) => b.at-a.at)) {
    const answer = formatNote(note);
    if (answer) return {display:PRIVATE_READING_PREFIX + answer, origin:readingOrigin(note)};
  }
  return null;
}

export function privateReadingAnswer(journal, window) {
  return selectPrivateReading(journal, window)?.display ?? null;
}

export function readingFollowupKind(text) {
  if (typeof text !== 'string' || text.length > 50) return '';
  if (/^(?:那|所以)?(?:你)?(?:刚才|当时)?(?:记下的|摘下的|引用的|读到的)?(?:那句)?(?:原文|原句)(?:和出处|的出处)?(?:是什么|是哪句|在哪儿|是啥|呢)[？?！!。]*$/u.test(text)) return 'excerpt';
  if (/^(?:那|所以)?你(?:当时)?(?:为什[么麼]|为啥|怎么会)(?:会|这么|那么)?(?:对(?:那|这)(?:一)?(?:句(?:话)?|条评论|段话|个说法|个比喻|件事|个发现)(?:这么|那么)?感兴趣|喜欢(?:那|这)(?:一)?(?:句(?:话)?|个比喻|条评论)|在意(?:那|这)(?:一)?句(?:话)?)[？?呀呢啊～~。！!]*$/u.test(text)) return 'why';
  if (/^(?:那|所以)?你(?:真(?:的)?|确实|当时|到底)?(?:有(?:没有)?|是(?:不)?是)?(?:看(?:了|到|过)?(?:画面|视频)|听(?:到|了|过)?(?:声音|音频|解说))(?:[、，或和还 ]*(?:听(?:到|了)?(?:声音|音频|解说)|看(?:到|了)?(?:视频|画面)))?[了过吗没嘛呢？?！!。]*$/u.test(text)) return 'media';
  return '';
}

export function createPrivateReadingConversation() {
  let recent = null;
  let epoch = 0;
  const hash = text => createHash('sha256').update(text).digest('hex');
  return {
    forget() { recent = null; ++epoch; },
    async tell(owner, display, send, origin) {
      const turn = ++epoch;
      recent = null;
      const receipt = await send(display);
      if (turn === epoch && Number.isSafeInteger(receipt?.message_id) && receipt.message_id !== 0 && !receipt.experienceReceiptPending)
        recent = {owner:String(owner), messageId:receipt.message_id, digest:hash(display), origin, at:Date.now(), answered:new Set(), sending:new Set()};
    },
    async sendFollowup(owner, journal, kind, send) {
      const prior = recent;
      if (prior?.owner === String(owner) && prior.sending.has(kind)) return true;
      const display = this.follow(owner, journal, kind);
      if (!display) return false;
      prior.sending.add(kind);
      try {
        await send(display);
      } catch (error) {
        if (error instanceof PrivateReadingPreparationError && recent === prior) prior.answered.delete(kind);
        throw error;
      } finally {
        prior.sending.delete(kind);
      }
      return true;
    },
    follow(owner, journal, kind, now=Date.now()) {
      const prior = recent;
      if (!prior || !['why','media','excerpt'].includes(kind) || prior.answered.has(kind) || prior.owner !== String(owner) || now < prior.at || now - prior.at > 10 * 60000) return null;
      for (const note of journal.notes) {
        if (prior.origin && readingOrigin(note) !== prior.origin) continue;
        const original = formatNote(note);
        if (!original || hash(PRIVATE_READING_PREFIX + original) !== prior.digest) continue;
        if (kind === 'excerpt' && note.coverage !== 'public-article-passage') continue;
        prior.answered.add(kind);
        if (kind === 'excerpt') {
          const url = new URL(note.url);
          const link = !url.search && !url.hash && url.href.length <= 512 && !SENSITIVE_RE.test(url.href) ? ' ' + url.href : '';
          return PRIVATE_READING_PREFIX + '《' + note.title + '》里那句是「' + note.article.quote + '」。' + link;
        }
        if (kind === 'media') {
          const coverage = note.coverage === 'public-floor-sample' ? '帖子' + pageLabel(note.discussion.page) + '的几个楼层' :
            {'public-article-passage':'网页正文中的一段','public-comment-sample':'评论区第一页的几条留言','title-only':'标题','title-and-snippet':'标题和搜索摘要'}[note.coverage];
          return PRIVATE_READING_PREFIX + '当时我只读了' + coverage + '。画面没看，声音也没听。';
        }
        const pin = note.selectedSource;
        if (pin) {
          const row = note.discussion.rows.find(r => String(r.id ?? r.floor) === pin.row);
          const who = note.discussion.platform === 'tieba' ? row.floor + '楼的' + row.author : row.author;
          const attribution = who + '写了「' + pin.quote + '」。';
          if (!note.reaction.startsWith(attribution)) return null;
          const thought = note.reaction.slice(attribution.length).trim();
          if (!thought) return null;
          const topic = Array.isArray(note.topics) ? displayText(note.topics[0], 30) : '';
          const anchor = displayText(note.evidence, 80);
          const linkedInterest = topic && anchor && ['text','search-and-text'].includes(note.matchBasis) &&
            (note.title.includes(anchor) || (typeof note.summary === 'string' && note.summary.includes(anchor)));
          const context = linkedInterest ? '原本勾起我兴趣的是' + topic + '，结果我记住了「' + pin.quote + '」。' :
            '我在意的是「' + pin.quote + '」。';
          return PRIVATE_READING_PREFIX + context + thought;
        }
        return PRIVATE_READING_PREFIX + '翻到《' + note.title + '》的时候，我记下的是：' + note.reaction;
      }
      return null;
    }
  };
}

class PrivateReadingPreparationError extends Error {}

export function sendPrivateReadingDisplay(owner, recorder, onebotSend, display) {
  // Trust the audited recipient and current owned operation only. Hash the UTF-8
  // display while recording an explicit summary instead of a spoken quotation.
  if (!display.startsWith(PRIVATE_READING_PREFIX) || SENSITIVE_RE.test(display))
    throw new Error('Invalid private reading display');
  const hash = createHash('sha256').update(display).digest('hex');
  let attempt;
  try {
    attempt = recorder.prepare({key:'private:' + owner, messages:[PRIVATE_READING_RECEIPT],
      media:{kind:'private-reading-display', wire_text_sha256:hash}});
  } catch (cause) {
    throw new PrivateReadingPreparationError('阅读私记发送准备失败', {cause});
  }
  return onebotSend('private', Number(owner), display, null, null, {attempt,partIndex:0});
}
